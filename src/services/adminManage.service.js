/**
 * Full administration from the Android app and the web dashboard: create / edit / delete users and set
 * their passwords, list everything (properties, tenders, bids, verifications, payments), edit or delete
 * bids while the tender is open (FR-13 stays enforced), and delete verification requests.
 */
const bcrypt = require('bcrypt');
const env = require('../config/env');
const ApiError = require('../utils/ApiError');
const {
  User,
  LoginAttempt,
  PasswordReset,
  RefreshToken,
  Property,
  Favorite,
  Tender,
  Bid,
  VerificationRequest,
  Notification,
  ModerationLog,
  Payment,
} = require('../models');
const { ROLES, ACCOUNT_STATUS, CONTENT_STATUS, TENDER_STATUS, VERIFICATION_STATUS, NOTIFICATION_TYPES } = require('../config/constants');
const notifications = require('./notification.service');

const escapeRx = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

async function loadManageableUser(id, admin) {
  const u = await User.findById(id);
  if (!u) throw ApiError.notFound('USER_NOT_FOUND', 'المستخدم غير موجود');
  if (u.role === ROLES.ADMIN && String(u._id) !== String(admin._id)) {
    throw ApiError.forbidden('CANNOT_MODERATE_ADMIN', 'لا يمكن تعديل حساب مدير آخر');
  }
  return u;
}

async function assertEmailFree(email, exceptId) {
  const f = { email: email.toLowerCase().trim() };
  if (exceptId) f._id = { $ne: exceptId };
  if (await User.exists(f)) throw ApiError.conflict('EMAIL_TAKEN', 'البريد الإلكتروني مستخدم مسبقاً', { field: 'email' });
}

async function createUser(admin, data) {
  await assertEmailFree(data.email);
  if (data.role === ROLES.CONTRACTOR && !data.companyName) {
    throw ApiError.badRequest('VALIDATION_ERROR', 'اسم الشركة / المكتب الهندسي مطلوب للمتعهد', { field: 'companyName' });
  }
  const { password, verificationStatus, status, ...rest } = data;
  const u = await User.create({
    ...rest,
    passwordHash: await bcrypt.hash(password, env.bcryptRounds),
    status: status || ACCOUNT_STATUS.ACTIVE,
    verificationStatus: data.role === ROLES.CONTRACTOR && verificationStatus ? verificationStatus : VERIFICATION_STATUS.NONE,
    statusReview: { by: admin._id, at: new Date(), action: 'created_by_admin' },
  });
  await ModerationLog.create({ admin: admin._id, targetType: 'user', targetId: u._id, action: 'create', reason: 'إنشاء من الإدارة' });
  return u;
}

async function updateUser(id, admin, patch) {
  const u = await loadManageableUser(id, admin);
  if (patch.email) await assertEmailFree(patch.email, u._id);
  if (patch.verificationStatus !== undefined && u.role !== ROLES.CONTRACTOR) {
    throw ApiError.badRequest('VALIDATION_ERROR', 'حالة التوثيق تخص المتعهدين فقط', { field: 'verificationStatus' });
  }
  Object.assign(u, patch);
  await u.save();
  await ModerationLog.create({ admin: admin._id, targetType: 'user', targetId: u._id, action: 'update', reason: Object.keys(patch).join(', ') });
  return u;
}

async function setPassword(id, admin, newPassword) {
  const u = await loadManageableUser(id, admin);
  await User.updateOne(
    { _id: u._id },
    { passwordHash: await bcrypt.hash(newPassword, env.bcryptRounds), failedLoginCount: 0, $unset: { lockUntil: 1 } }
  );
  await RefreshToken.updateMany({ user: u._id, revokedAt: { $exists: false } }, { revokedAt: new Date() });
  await ModerationLog.create({ admin: admin._id, targetType: 'user', targetId: u._id, action: 'password_reset', reason: 'تعيين كلمة مرور من الإدارة' });
  await notifications.notify(u._id, {
    type: NOTIFICATION_TYPES.ROLE_CHANGED,
    title: 'تم تغيير كلمة المرور',
    body: 'قامت إدارة المنصة بتعيين كلمة مرور جديدة لحسابك. سجّل الدخول بها.',
    data: { passwordReset: true },
  });
  return { updated: true };
}

/** Hard-deletes the account; content is soft-deleted, open bids withdrawn, payments kept as financial records. */
async function deleteUser(id, admin) {
  const u = await User.findById(id);
  if (!u) throw ApiError.notFound('USER_NOT_FOUND', 'المستخدم غير موجود');
  if (u.role === ROLES.ADMIN) throw ApiError.forbidden('CANNOT_MODERATE_ADMIN', 'لا يمكن حذف حساب مدير');
  const at = new Date();

  await Property.updateMany({ owner: u._id, status: { $ne: CONTENT_STATUS.DELETED } }, { status: CONTENT_STATUS.DELETED, deletedAt: at, deletedBy: admin._id });
  await Tender.updateMany({ owner: u._id, status: { $in: [TENDER_STATUS.DRAFT, TENDER_STATUS.OPEN] } }, { status: TENDER_STATUS.CANCELLED });
  await Tender.updateMany({ owner: u._id }, { visibility: CONTENT_STATUS.DELETED });

  const openTenders = await Tender.find({ status: TENDER_STATUS.OPEN }).select('_id');
  const openBids = await Bid.find({ contractor: u._id, isWithdrawn: false, tender: { $in: openTenders.map((t) => t._id) } });
  for (const b of openBids) {
    const r = await Bid.updateOne({ _id: b._id, isWithdrawn: false }, { isWithdrawn: true, withdrawnAt: at });
    if (r.modifiedCount) await Tender.updateOne({ _id: b.tender }, { $inc: { activeBidsCount: -1 } });
  }

  await Promise.all([
    VerificationRequest.deleteMany({ contractor: u._id }),
    Favorite.deleteMany({ user: u._id }),
    Notification.deleteMany({ user: u._id }),
    RefreshToken.deleteMany({ user: u._id }),
    LoginAttempt.deleteMany({ user: u._id }),
    PasswordReset.deleteMany({ user: u._id }),
  ]);
  await User.deleteOne({ _id: u._id });
  await ModerationLog.create({ admin: admin._id, targetType: 'user', targetId: u._id, action: 'delete', reason: `${u.fullName} <${u.email}>` });
  return { deleted: true };
}

async function listProperties({ status, q, owner, purpose }, { skip, limit }) {
  const f = {};
  f.status = status || { $ne: CONTENT_STATUS.DELETED };
  if (owner) f.owner = owner;
  if (purpose) f.purpose = purpose;
  if (q) f.$or = [{ title: escapeRx(q) }, { city: escapeRx(q) }, { description: escapeRx(q) }];
  const [items, total] = await Promise.all([
    Property.find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('owner', 'fullName email phone'),
    Property.countDocuments(f),
  ]);
  return { items, total };
}

async function listTenders({ status, visibility, q, owner }, { skip, limit }) {
  const f = {};
  f.visibility = visibility || { $ne: CONTENT_STATUS.DELETED };
  if (status) f.status = status;
  if (owner) f.owner = owner;
  if (q) f.$or = [{ title: escapeRx(q) }, { city: escapeRx(q) }, { description: escapeRx(q) }];
  const [items, total] = await Promise.all([
    Tender.find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('owner', 'fullName email companyName'),
    Tender.countDocuments(f),
  ]);
  return { items, total };
}

function presentBid(b) {
  const o = b.toJSON();
  o.contractor = b.contractor && b.contractor._id
    ? { id: String(b.contractor._id), fullName: b.contractor.fullName, companyName: b.contractor.companyName, email: b.contractor.email }
    : null;
  o.tender = b.tender && b.tender._id
    ? { id: String(b.tender._id), title: b.tender.title, status: b.tender.status, deadline: b.tender.deadline }
    : { id: String(b.tender) };
  return o;
}

async function listBids({ tender, contractor, includeWithdrawn }, { skip, limit }) {
  const f = {};
  if (tender) f.tender = tender;
  if (contractor) f.contractor = contractor;
  if (!includeWithdrawn) f.isWithdrawn = false;
  const [items, total] = await Promise.all([
    Bid.find(f)
      .sort({ submittedAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('contractor', 'fullName companyName email')
      .populate('tender', 'title status deadline'),
    Bid.countDocuments(f),
  ]);
  return { items: items.map(presentBid), total };
}

async function loadBidOnOpenTender(id) {
  const b = await Bid.findById(id);
  if (!b) throw ApiError.notFound('BID_NOT_FOUND', 'العرض غير موجود');
  const t = await Tender.findById(b.tender);
  if (!t || t.status !== TENDER_STATUS.OPEN || t.deadline <= new Date()) {
    throw ApiError.conflict('TENDER_CLOSED', 'العروض مقفلة بعد إغلاق المناقصة حفاظاً على عدالة الفرز (FR-13)');
  }
  return { b, t };
}

async function updateBid(id, admin, patch) {
  const { b } = await loadBidOnOpenTender(id);
  if (b.isWithdrawn) throw ApiError.conflict('BID_WITHDRAWN', 'تم سحب هذا العرض مسبقاً');
  b.history.push({ totalPrice: b.totalPrice, durationDays: b.durationDays, at: b.submittedAt });
  if (patch.totalPrice !== undefined) b.totalPrice = patch.totalPrice;
  if (patch.durationDays !== undefined) b.durationDays = patch.durationDays;
  if (patch.notes !== undefined) b.notes = patch.notes;
  await b.save();
  await ModerationLog.create({ admin: admin._id, targetType: 'bid', targetId: b._id, action: 'update', reason: Object.keys(patch).join(', ') });
  await b.populate('contractor', 'fullName companyName email');
  await b.populate('tender', 'title status deadline');
  return presentBid(b);
}

async function deleteBid(id, admin) {
  const { b, t } = await loadBidOnOpenTender(id);
  await Bid.deleteOne({ _id: b._id });
  if (!b.isWithdrawn) await Tender.updateOne({ _id: t._id }, { $inc: { activeBidsCount: -1 } });
  await ModerationLog.create({ admin: admin._id, targetType: 'bid', targetId: b._id, action: 'delete', reason: `مناقصة «${t.title}»` });
  await notifications.notify(b.contractor, {
    type: NOTIFICATION_TYPES.CONTENT_DELETED,
    title: 'تم حذف عرضك من قبل الإدارة',
    body: `حُذف عرضك على مناقصة «${t.title}». يمكنك تقديم عرض جديد قبل موعد الإغلاق.`,
    data: { tenderId: String(t._id) },
  });
  return { deleted: true };
}

async function deleteVerification(id, admin) {
  const r = await VerificationRequest.findById(id);
  if (!r) throw ApiError.notFound('VERIFICATION_NOT_FOUND', 'طلب التوثيق غير موجود');
  await VerificationRequest.deleteOne({ _id: r._id });
  const latest = await VerificationRequest.findOne({ contractor: r.contractor }).sort({ createdAt: -1 });
  const next = !latest
    ? VERIFICATION_STATUS.NONE
    : latest.status === 'approved'
      ? VERIFICATION_STATUS.VERIFIED
      : latest.status === 'pending'
        ? VERIFICATION_STATUS.PENDING
        : VERIFICATION_STATUS.REJECTED;
  await User.updateOne({ _id: r.contractor }, { verificationStatus: next });
  await ModerationLog.create({ admin: admin._id, targetType: 'verification', targetId: r._id, action: 'delete', reason: '—' });
  return { deleted: true, verificationStatus: next };
}

async function listPayments({ status, user }, { skip, limit }) {
  const f = {};
  if (status) f.status = status;
  if (user) f.user = user;
  const [items, total] = await Promise.all([
    Payment.find(f).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('user', 'fullName email').populate('property', 'title'),
    Payment.countDocuments(f),
  ]);
  return { items, total };
}

module.exports = {
  createUser,
  updateUser,
  setPassword,
  deleteUser,
  listProperties,
  listTenders,
  listBids,
  updateBid,
  deleteBid,
  deleteVerification,
  listPayments,
};
