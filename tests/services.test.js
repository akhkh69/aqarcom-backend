/**
 * Paid real-estate services: registry extract, market value estimate and property tax.
 * Stripe is replaced by a fake client; a request is delivered only after Stripe confirms the payment.
 */
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.STORAGE_DIR = require('path').join(__dirname, '.storage-services');
process.env.BCRYPT_ROUNDS = '10';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fake';

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const fileStore = require('../src/utils/fileStore');
const payments = require('../src/services/payment.service');
const { User, ServiceRequest, Notification } = require('../src/models');

const MONGO = (process.env.MONGO_URI_TEST || 'mongodb://127.0.0.1:27017/aqarcom_test') + '_services';
const API = '/api/v1';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
jest.setTimeout(60000);

const intents = new Map();
const fakeStripe = {
  paymentIntents: {
    create: jest.fn(async (params) => {
      const id = `pi_${intents.size + 1}`;
      const pi = { id, client_secret: `${id}_secret`, amount: params.amount, currency: params.currency, status: 'requires_payment_method', metadata: params.metadata };
      intents.set(id, pi);
      return pi;
    }),
    retrieve: jest.fn(async (id) => intents.get(id)),
  },
  webhooks: { constructEvent: jest.fn(() => { throw new Error('unused'); }) },
};

const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const users = {};

async function register(role, makeAdmin) {
  const email = `${role}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@test.sy`;
  const body = { fullName: `Test ${role}`, email, phone: '+963944000111', password: 'Passw0rd!', role, companyName: role === 'contractor' ? 'شركة' : undefined };
  const res = await request(app).post(`${API}/auth/register`).send(body);
  expect(res.status).toBe(201);
  await User.collection.updateOne({ email }, { $set: { status: 'active', ...(makeAdmin ? { role: 'admin' } : {}) } });
  const login = await request(app).post(`${API}/auth/login`).send({ email, password: 'Passw0rd!' });
  return { id: login.body.data.user.id, token: login.body.data.accessToken };
}

async function payAndConfirm(user, requestId) {
  const r = await request(app).post(`${API}/services/requests/${requestId}/pay`).set(auth(user));
  expect(r.status).toBe(201);
  [...intents.values()].pop().status = 'succeeded';
  const s = await request(app).post(`${API}/payments/${r.body.data.paymentId}/sync`).set(auth(user));
  expect(s.body.data.status).toBe('paid');
  return r.body.data;
}

beforeAll(async () => {
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await fileStore.ensureDirs();
  payments.setClient(fakeStripe);
  users.seeker = await register('user');
  users.landlord = await register('property_owner');
  users.contractor = await register('contractor');
  users.admin = await register('user', true);
});

afterAll(async () => {
  await mongoose.disconnect();
  require('fs').rmSync(process.env.STORAGE_DIR, { recursive: true, force: true });
});

describe('Real-estate services', () => {
  let zone;
  let extractId;
  let valueId;

  test('settings and zones: users see zones without prices', async () => {
    const s = await request(app).get(`${API}/services/settings`).set(auth(users.seeker));
    expect(s.body.data).toMatchObject({ paymentsEnabled: true, registryExtractFee: 5, marketValueFee: 10, taxRatePercent: 1 });
    const z = await request(app).get(`${API}/services/zones`).set(auth(users.seeker)).query({ q: 'المزة' });
    expect(z.status).toBe(200);
    zone = z.body.data[0];
    expect(zone).toMatchObject({ code: '103', city: 'دمشق' });
    expect(zone.pricePerSqm).toBeUndefined();
    expect((await request(app).get(`${API}/services/zones`)).status).toBe(401);
  });

  test('registry extract: pay, admin uploads the file, user downloads it', async () => {
    const bad = await request(app).post(`${API}/services/requests`).set(auth(users.contractor)).send({ type: 'registry_extract', city: 'دمشق', zoneCode: '103' });
    expect(bad.status).toBe(400);
    const c = await request(app).post(`${API}/services/requests`).set(auth(users.contractor)).send({ type: 'registry_extract', city: 'دمشق', zoneCode: '103', propertyNumber: '1542/7', fee: 0.01 });
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ status: 'pending_payment', fee: 5 });
    extractId = c.body.data.id;

    expect((await request(app).post(`${API}/admin/service-requests/${extractId}/document`).set(auth(users.admin)).attach('file', PDF, { filename: 'qaid.pdf', contentType: 'application/pdf' })).status).toBe(409);

    const paid = await payAndConfirm(users.contractor, extractId);
    expect(paid.amount).toBe(5);
    expect(fakeStripe.paymentIntents.create.mock.calls.pop()[0].amount).toBe(500);
    expect((await ServiceRequest.findById(extractId)).status).toBe('processing');
    expect(await Notification.countDocuments({ user: users.admin.id, type: 'service_request_received' })).toBe(1);
    expect((await request(app).post(`${API}/services/requests/${extractId}/pay`).set(auth(users.contractor))).status).toBe(409);
    expect((await request(app).get(`${API}/services/requests/${extractId}/document`).set(auth(users.contractor))).status).toBe(404);

    const up = await request(app).post(`${API}/admin/service-requests/${extractId}/document`).set(auth(users.admin)).field('note', 'صادر عن المديرية').attach('file', PDF, { filename: 'qaid.pdf', contentType: 'application/pdf' });
    expect(up.status).toBe(200);
    expect(up.body.data.status).toBe('completed');
    expect(up.body.data.document.originalName).toBe('qaid.pdf');
    expect(up.body.data.document.storageKey).toBeUndefined();

    const dl = await request(app).get(`${API}/services/requests/${extractId}/document`).set(auth(users.contractor));
    expect(dl.status).toBe(200);
    expect(Buffer.from(dl.body).subarray(0, 4).toString()).toBe('%PDF');
    expect((await request(app).get(`${API}/services/requests/${extractId}/document`).set(auth(users.seeker))).status).toBe(404);
  });

  test('market value: computed from the zone after payment, admin may correct it', async () => {
    const c = await request(app).post(`${API}/services/requests`).set(auth(users.seeker)).send({ type: 'market_value', zoneId: zone.id, area: 100 });
    expect(c.status).toBe(201);
    expect(c.body.data.result).toBeUndefined();
    valueId = c.body.data.id;
    await payAndConfirm(users.seeker, valueId);
    const r = await request(app).get(`${API}/services/requests/${valueId}`).set(auth(users.seeker));
    expect(r.body.data.status).toBe('completed');
    expect(r.body.data.result).toMatchObject({ marketValue: 140000, pricePerSqm: 1400, estimated: true });

    const adj = await request(app).patch(`${API}/admin/service-requests/${valueId}/market-value`).set(auth(users.admin)).send({ marketValue: 150000, note: 'كشف حسي' });
    expect(adj.status).toBe(200);
    expect(adj.body.data.result).toMatchObject({ marketValue: 150000, estimated: false });
    expect(await Notification.countDocuments({ user: users.seeker.id, type: 'service_updated' })).toBe(1);
  });

  test('property tax: only owners and individuals, rate from settings, paid once', async () => {
    expect((await request(app).post(`${API}/services/requests`).set(auth(users.contractor)).send({ type: 'property_tax', marketValueRequestId: valueId })).status).toBe(403);
    expect((await request(app).post(`${API}/services/requests`).set(auth(users.landlord)).send({ type: 'property_tax', marketValueRequestId: valueId })).status).toBe(400);

    const set = await request(app).patch(`${API}/admin/service-settings`).set(auth(users.admin)).send({ taxRatePercent: 2 });
    expect(set.body.data.taxRatePercent).toBe(2);
    const t = await request(app).post(`${API}/services/requests`).set(auth(users.seeker)).send({ type: 'property_tax', marketValueRequestId: valueId });
    expect(t.status).toBe(201);
    expect(t.body.data).toMatchObject({ fee: 3000, tax: { marketValue: 150000, ratePercent: 2 } });
    await payAndConfirm(users.seeker, t.body.data.id);
    expect((await ServiceRequest.findById(t.body.data.id)).status).toBe('completed');
    const again = await request(app).post(`${API}/services/requests`).set(auth(users.seeker)).send({ type: 'property_tax', marketValueRequestId: valueId });
    expect(again.status).toBe(409);
  });

  test('admin manages prices and zones; non-admins cannot', async () => {
    expect((await request(app).patch(`${API}/admin/service-settings`).set(auth(users.landlord)).send({ marketValueFee: 1 })).status).toBe(403);
    expect((await request(app).patch(`${API}/admin/service-settings`).set(auth(users.admin)).send({ marketValueFee: 0.1 })).status).toBe(400);
    await request(app).patch(`${API}/admin/service-settings`).set(auth(users.admin)).send({ registryExtractFee: 7 });
    const c = await request(app).post(`${API}/services/requests`).set(auth(users.landlord)).send({ type: 'registry_extract', city: 'حلب', zoneName: 'الشهباء', propertyNumber: '12' });
    expect(c.body.data.fee).toBe(7);

    const z = await request(app).post(`${API}/admin/zones`).set(auth(users.admin)).send({ code: '999', name: 'منطقة اختبار', city: 'حماة', pricePerSqm: 300 });
    expect(z.status).toBe(201);
    expect((await request(app).post(`${API}/admin/zones`).set(auth(users.admin)).send({ code: '999', name: 'مكرر', city: 'حماة', pricePerSqm: 1 })).status).toBe(409);
    const list = await request(app).get(`${API}/admin/zones`).set(auth(users.admin)).query({ q: '999' });
    expect(list.body.data[0].pricePerSqm).toBe(300);
    expect((await request(app).patch(`${API}/admin/zones/${z.body.data.id}`).set(auth(users.admin)).send({ pricePerSqm: 350 })).body.data.pricePerSqm).toBe(350);
    expect((await request(app).delete(`${API}/admin/zones/${z.body.data.id}`).set(auth(users.admin))).status).toBe(200);

    const all = await request(app).get(`${API}/admin/service-requests`).set(auth(users.admin)).query({ type: 'registry_extract' });
    expect(all.body.meta.total).toBe(2);
    expect(all.body.data[0].user.fullName).toBeDefined();
    const stats = await request(app).get(`${API}/admin/stats`).set(auth(users.admin));
    expect(stats.body.data.services.pendingExtracts).toBe(0);
  });

  test('admin rejects a paid extract with a reason; unpaid requests can be cancelled', async () => {
    const c = await request(app).post(`${API}/services/requests`).set(auth(users.seeker)).send({ type: 'registry_extract', city: 'حمص', zoneCode: '301', propertyNumber: '5' });
    expect((await request(app).post(`${API}/services/requests/${c.body.data.id}/cancel`).set(auth(users.seeker))).body.data.status).toBe('canceled');

    const d = await request(app).post(`${API}/services/requests`).set(auth(users.seeker)).send({ type: 'registry_extract', city: 'حمص', zoneCode: '301', propertyNumber: '6' });
    await payAndConfirm(users.seeker, d.body.data.id);
    expect((await request(app).post(`${API}/services/requests/${d.body.data.id}/cancel`).set(auth(users.seeker))).status).toBe(409);
    expect((await request(app).post(`${API}/admin/service-requests/${d.body.data.id}/reject`).set(auth(users.admin)).send({ reason: 'x' })).status).toBe(400);
    const rej = await request(app).post(`${API}/admin/service-requests/${d.body.data.id}/reject`).set(auth(users.admin)).send({ reason: 'رقم العقار غير موجود في السجل' });
    expect(rej.body.data.status).toBe('rejected');

    const mine = await request(app).get(`${API}/services/requests/mine`).set(auth(users.seeker));
    expect(mine.body.data.length).toBeGreaterThanOrEqual(4);
  });
});
