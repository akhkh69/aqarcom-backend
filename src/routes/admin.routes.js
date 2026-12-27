const router = require('express').Router();
const c = require('../controllers/admin.controller');
const re = require('../controllers/realEstate.controller');
const upload = require('../middleware/upload');
const validate = require('../middleware/validate');
const { authenticate, authorize } = require('../middleware/auth');
const { ROLES } = require('../config/constants');
const v = require('../validators');

router.use(authenticate, authorize(ROLES.ADMIN));

router.get('/stats', c.stats); // FR-28
router.get('/review-queue', validate(v.admin.queue, 'query'), c.queue); // FR-27

router.post('/properties/:id/moderate', validate(v.admin.moderate), c.moderateProperty);
router.get('/properties/:id/moderation-history', c.propertyHistory);
router.post('/tenders/:id/moderate', validate(v.admin.moderate), c.moderateTender);
router.get('/tenders/:id/moderation-history', c.tenderHistory);

router.get('/users', validate(v.admin.users, 'query'), c.users);
router.post('/users', validate(v.admin.createUser), c.createUser);
router.get('/users/:id', c.user);
router.patch('/users/:id', validate(v.admin.updateUser), c.updateUser);
router.delete('/users/:id', c.deleteUser);
router.post('/users/:id/password', validate(v.admin.setPassword), c.setPassword);
// approve | reject | suspend | reactivate — the only way an account gains privileges
router.post('/users/:id/:action(approve|reject|suspend|reactivate)', validate(v.admin.userAction), c.userAction);
router.post('/users/:id/role', validate(v.admin.changeRole), c.changeRole);
router.post('/users/:id/status', validate(v.admin.userStatus), c.setUserStatus);

// engineering verification (FR-24)
router.get('/verifications', validate(v.admin.verifications, 'query'), c.verifications);
router.get('/verifications/:id', c.verification);
router.get('/verifications/:id/documents/:docId', c.verificationDocument);
router.post('/verifications/:id/decision', validate(v.admin.verificationDecision), c.decideVerification);
router.delete('/verifications/:id', c.deleteVerification);

// full listings for the app & web dashboard
router.get('/properties', validate(v.admin.properties, 'query'), c.properties);
router.get('/tenders', validate(v.admin.tenders, 'query'), c.tenders);
router.get('/bids', validate(v.admin.bids, 'query'), c.bids);
router.patch('/bids/:id', validate(v.admin.updateBid), c.updateBid);
router.delete('/bids/:id', c.deleteBid);
router.get('/payments', validate(v.admin.payments, 'query'), c.payments);

router.get('/service-settings', re.adminSettings);
router.patch('/service-settings', validate(v.services.settings), re.adminUpdateSettings);
router.get('/zones', validate(v.services.zoneList, 'query'), re.adminZones);
router.post('/zones', validate(v.services.zoneCreate), re.adminCreateZone);
router.patch('/zones/:id', validate(v.services.zoneUpdate), re.adminUpdateZone);
router.delete('/zones/:id', re.adminDeleteZone);
router.get('/service-requests', validate(v.services.adminList, 'query'), re.adminRequests);
router.get('/service-requests/:id', re.adminRequest);
router.get('/service-requests/:id/document', re.document);
router.post('/service-requests/:id/document', upload.serviceDocument, validate(v.services.documentMeta), re.adminUpload);
router.post('/service-requests/:id/reject', validate(v.services.reject), re.adminReject);
router.patch('/service-requests/:id/market-value', validate(v.services.marketValue), re.adminMarketValue);

module.exports = router;
