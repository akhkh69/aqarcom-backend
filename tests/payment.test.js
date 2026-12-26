/**
 * FR-29 — featured listings through Stripe. Stripe itself is replaced by a fake client,
 * so the tests check our rules: server-side prices, owner-only, paid only when Stripe says so.
 */
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.STORAGE_DIR = require('path').join(__dirname, '.storage-pay');
process.env.BCRYPT_ROUNDS = '10';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fake';

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const fileStore = require('../src/utils/fileStore');
const payments = require('../src/services/payment.service');
const { User, Property, Payment, Notification } = require('../src/models');

const MONGO = (process.env.MONGO_URI_TEST || 'mongodb://127.0.0.1:27017/aqarcom_test') + '_payments';
const API = '/api/v1';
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
  webhooks: {
    constructEvent: jest.fn((raw, sig) => {
      if (sig !== 'good-signature') throw new Error('bad signature');
      return JSON.parse(raw.toString());
    }),
  },
};

const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const users = {};
let propertyId;

async function register(role) {
  const email = `${role}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@test.sy`;
  const res = await request(app).post(`${API}/auth/register`).send({ fullName: `Test ${role}`, email, phone: '+963944000111', password: 'Passw0rd!', role });
  expect(res.status).toBe(201);
  await User.collection.updateOne({ email }, { $set: { status: 'active' } });
  const login = await request(app).post(`${API}/auth/login`).send({ email, password: 'Passw0rd!' });
  return { id: login.body.data.user.id, token: login.body.data.accessToken };
}

beforeAll(async () => {
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();
  await fileStore.ensureDirs();
  payments.setClient(fakeStripe);
  users.landlord = await register('property_owner');
  users.other = await register('property_owner');
  users.seeker = await register('user');
  const p = await request(app)
    .post(`${API}/properties`)
    .set(auth(users.landlord))
    .send({ title: 'شقة للتمييز', propertyType: 'apartment', purpose: 'sale', price: 50000, area: 120, city: 'دمشق', latitude: 33.5, longitude: 36.3 });
  expect(p.status).toBe(201);
  propertyId = p.body.data.id;
  await request(app)
    .post(`${API}/properties`)
    .set(auth(users.landlord))
    .send({ title: 'إعلان أحدث غير مميز', propertyType: 'apartment', purpose: 'sale', price: 1000, area: 80, city: 'دمشق', latitude: 33.5, longitude: 36.3 });
});

afterAll(async () => {
  await mongoose.disconnect();
  require('fs').rmSync(process.env.STORAGE_DIR, { recursive: true, force: true });
});

describe('Featured listings — Stripe (FR-29)', () => {
  test('plans come from the server with their prices', async () => {
    const r = await request(app).get(`${API}/payments/plans`);
    expect(r.status).toBe(200);
    expect(r.body.data.map((p) => p.id)).toEqual(['week', 'half_month', 'month']);
    expect(r.body.data[0]).toMatchObject({ days: 7, amount: 5, currency: 'usd' });
  });

  test('only the owner of the listing can pay to feature it', async () => {
    const body = { propertyId, planId: 'week' };
    expect((await request(app).post(`${API}/payments/featured`).send(body)).status).toBe(401);
    expect((await request(app).post(`${API}/payments/featured`).set(auth(users.seeker)).send(body)).status).toBe(403);
    const other = await request(app).post(`${API}/payments/featured`).set(auth(users.other)).send(body);
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('NOT_PROPERTY_OWNER');
    const bad = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'free' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('PLAN_NOT_FOUND');
  });

  test('pay → listing is featured only after Stripe confirms, then sorted first', async () => {
    const r = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'week', amount: 0.01 });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ amount: 5, currency: 'usd', days: 7 });
    expect(r.body.data.clientSecret).toMatch(/_secret$/);
    expect(fakeStripe.paymentIntents.create.mock.calls[0][0].amount).toBe(500);
    const paymentId = r.body.data.paymentId;

    const pending = await request(app).post(`${API}/payments/${paymentId}/sync`).set(auth(users.landlord));
    expect(pending.body.data.status).toBe('pending');
    expect((await Property.findById(propertyId)).featuredUntil).toBeUndefined();

    expect((await request(app).post(`${API}/payments/${paymentId}/sync`).set(auth(users.other))).status).toBe(404);

    const pi = [...intents.values()].pop();
    pi.status = 'succeeded';
    const paid = await request(app).post(`${API}/payments/${paymentId}/sync`).set(auth(users.landlord));
    expect(paid.body.data.status).toBe('paid');
    const until = new Date(paid.body.data.featuredUntil).getTime();
    expect(until).toBeGreaterThan(Date.now() + 6.9 * 86400000);

    const again = await request(app).post(`${API}/payments/${paymentId}/sync`).set(auth(users.landlord));
    expect(again.body.data.featuredUntil).toBe(paid.body.data.featuredUntil);
    expect(await Notification.countDocuments({ type: 'payment_succeeded' })).toBe(1);

    const detail = await request(app).get(`${API}/properties/${propertyId}`);
    expect(detail.body.data.isFeatured).toBe(true);
    const list = await request(app).get(`${API}/properties`);
    expect(list.body.data[0].id).toBe(propertyId);
    expect(list.body.data[1].isFeatured).toBe(false);
  });

  test('a second plan extends the current featured period', async () => {
    const before = (await Property.findById(propertyId)).featuredUntil.getTime();
    const r = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'month' });
    [...intents.values()].pop().status = 'succeeded';
    const paid = await request(app).post(`${API}/payments/${r.body.data.paymentId}/sync`).set(auth(users.landlord));
    expect(new Date(paid.body.data.featuredUntil).getTime()).toBe(before + 30 * 86400000);
  });

  test('webhook needs a valid Stripe signature and marks the payment paid once', async () => {
    const r = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'week' });
    const pi = [...intents.values()].pop();
    const event = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { ...pi, status: 'succeeded' } } });
    const forged = await request(app).post(`${API}/payments/webhook`).set('Content-Type', 'application/json').set('stripe-signature', 'forged').send(event);
    expect(forged.status).toBe(400);
    expect((await Payment.findById(r.body.data.paymentId)).status).toBe('pending');

    const okRes = await request(app).post(`${API}/payments/webhook`).set('Content-Type', 'application/json').set('stripe-signature', 'good-signature').send(event);
    expect(okRes.status).toBe(200);
    expect((await Payment.findById(r.body.data.paymentId)).status).toBe('paid');
  });

  test('a Stripe amount that does not match the plan is rejected', async () => {
    const r = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'week' });
    const pi = [...intents.values()].pop();
    pi.status = 'succeeded';
    pi.amount = 1;
    const res = await request(app).post(`${API}/payments/${r.body.data.paymentId}/sync`).set(auth(users.landlord));
    expect(res.status).toBe(409);
    expect((await Payment.findById(r.body.data.paymentId)).status).toBe('pending');
  });

  test('expired featured listings lose the flag', async () => {
    await Property.updateOne({ _id: propertyId }, { $set: { featuredUntil: new Date(Date.now() - 1000) } });
    expect(await payments.expireFeatured()).toBe(1);
    const detail = await request(app).get(`${API}/properties/${propertyId}`);
    expect(detail.body.data.isFeatured).toBe(false);
  });

  test('with no Stripe key the plans list is empty (the app shows "payments disabled")', async () => {
    payments.setClient(null);
    const env = require('../src/config/env');
    const key = env.stripe.secretKey;
    env.stripe.secretKey = '';
    expect((await request(app).get(`${API}/payments/plans`)).body.data).toEqual([]);
    const r = await request(app).post(`${API}/payments/featured`).set(auth(users.landlord)).send({ propertyId, planId: 'week' });
    expect(r.status).toBe(503);
    env.stripe.secretKey = key;
    payments.setClient(fakeStripe);
  });
});
