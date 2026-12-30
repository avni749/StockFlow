const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const Tenant = require('../src/models/Tenant');
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const PaymentTransaction = require('../src/models/PaymentTransaction');
const secretService = require('../src/services/secretService');
const razorpayClient = require('../src/services/razorpayClient');

const KEY_SECRET = 'sec_val_key_secret';
const WEBHOOK_SECRET = 'sec_val_wh_secret';

function signWebhook(body, secret = WEBHOOK_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(body))
    .digest('hex');
}

async function setupAdminAndProduct(slug = 'sec-store', quantity = 50) {
  const regRes = await request(app)
    .post('/api/v1/auth/register')
    .send({
      businessName: `Store ${slug}`,
      slug,
      name: 'Admin',
      email: `${slug}@example.com`,
      password: 'Password123!',
    });
  assert.equal(regRes.status, 201);

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: `${slug}@example.com`, password: 'Password123!' });
  assert.equal(loginRes.status, 200);

  const { token, tenantId } = loginRes.body;

  await Tenant.findByIdAndUpdate(tenantId, {
    razorpayKeyId: 'rzp_test_sec',
    razorpayKeySecretEncrypted: secretService.encryptSecret(KEY_SECRET),
    razorpayWebhookSecretEncrypted: secretService.encryptSecret(WEBHOOK_SECRET),
  });

  const supRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Sup' });
  assert.equal(supRes.status, 201);

  const prodRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Item', SKU: `SKU-${slug}`, sellingPrice: 100 });
  assert.equal(prodRes.status, 201);

  const purRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId: supRes.body.supplier.id,
      items: [{ productId: prodRes.body.product.id, quantity, purchasePrice: 50 }],
    });
  assert.equal(purRes.status, 201);

  const recRes = await request(app)
    .post(`/api/v1/business/purchases/${purRes.body.purchase.id}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(recRes.status, 200);

  return { token, tenantId, supplierId: supRes.body.supplier.id, productId: prodRes.body.product.id, slug };
}

describe('Security, rate limiting, validation, and index tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    mock.restoreAll();
    process.env.NODE_ENV = 'test';
    await clearDatabase();
  });

  after(async () => {
    mock.restoreAll();
    process.env.NODE_ENV = 'test';
    await teardownTestDB();
  });

  it('removes /api/v1/test and sets helmet security headers', async () => {
    const res = await request(app).post('/api/v1/test').send({ hello: 'world' });
    assert.equal(res.status, 404);

    const healthRes = await request(app).get('/');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
  });

  it('handles bad JSON (400), oversized bodies (413), and keeps webhook rawBody signature working', async () => {
    const badJsonRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "broken');
    assert.equal(badJsonRes.status, 400);

    const bigPayload = { data: 'a'.repeat(120 * 1024) };
    const bigRes = await request(app)
      .post('/api/v1/auth/login')
      .send(bigPayload);
    assert.equal(bigRes.status, 413);

    // Webhook signature still works with express.json({ limit: '100kb', verify })
    const { tenantId, productId, slug } = await setupAdminAndProduct('sec-wh');
    const orderRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({
        customerName: 'Buyer',
        customerEmail: 'b@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 1 }],
      });
    assert.equal(orderRes.status, 201);

    await PaymentTransaction.create({
      tenantId,
      orderId: orderRes.body.order.id,
      razorpayOrderId: 'rzp_wh_raw',
      amount: 100,
      currency: 'INR',
      status: 'CREATED',
    });

    const payload = {
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_raw', order_id: 'rzp_wh_raw' } } },
    };
    const whRes = await request(app)
      .post('/api/v1/webhooks/razorpay')
      .set('x-razorpay-signature', signWebhook(payload))
      .send(payload);
    assert.equal(whRes.status, 200);
  });

  it('allows configured CORS origins and omits headers for unknown origins without throwing', async () => {
    const okRes = await request(app)
      .get('/')
      .set('Origin', 'http://localhost:5173');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['access-control-allow-origin'], 'http://localhost:5173');

    const badRes = await request(app)
      .get('/')
      .set('Origin', 'https://evil.example.com');
    assert.equal(badRes.status, 200);
    assert.equal(badRes.headers['access-control-allow-origin'], undefined);
  });

  it('rate limiter returns 429 after limit and successful logins do not count', async () => {
    const { createLoginLimiter } = require('../src/middlewares/rateLimiters');
    const testApp = express();
    testApp.use(express.json());
    testApp.post('/login', createLoginLimiter({ skip: () => false }), (req, res) => {
      if (req.body.ok) return res.status(200).json({ ok: true });
      return res.status(401).json({ message: 'Invalid' });
    });

    // 5 successful logins should not consume the 10-attempt failed login quota
    for (let i = 0; i < 5; i++) {
      const ok = await request(testApp).post('/login').send({ ok: true });
      assert.equal(ok.status, 200);
    }

    // 10 failed logins succeed with 401, 11th returns 429
    for (let i = 0; i < 10; i++) {
      const fail = await request(testApp).post('/login').send({ ok: false });
      assert.equal(fail.status, 401);
    }
    const blocked = await request(testApp).post('/login').send({ ok: false });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.body.message);
  });

  it('enforces order quantity (1..20 integers), max 20 products, and max 3 pending orders per email', async () => {
    const { token, productId, slug } = await setupAdminAndProduct('sec-ord', 100);

    const baseCustomer = {
      customerName: 'Buyer',
      customerEmail: 'limit@example.com',
      customerPhone: '9999999999',
      deliveryAddress: '123 St',
    };

    for (const badQty of ['1', 1.5, 0, 21]) {
      const res = await request(app)
        .post(`/api/v1/storefront/${slug}/orders`)
        .send({ ...baseCustomer, items: [{ productId, quantity: badQty }] });
      assert.equal(res.status, 400, `Expected 400 for qty ${JSON.stringify(badQty)}`);
    }

    // Duplicate productId merging to > 20
    const mergedOver = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({
        ...baseCustomer,
        items: [{ productId, quantity: 12 }, { productId, quantity: 10 }],
      });
    assert.equal(mergedOver.status, 400);

    // Max 20 products
    const tooManyProducts = Array.from({ length: 21 }, (_, i) => ({
      productId: `507f1f77bcf86cd7994390${String(i).padStart(2, '0')}`,
      quantity: 1,
    }));
    const maxProdRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({ ...baseCustomer, items: tooManyProducts });
    assert.equal(maxProdRes.status, 400);

    // Max 3 unexpired pending orders per email in store
    for (let i = 0; i < 3; i++) {
      const ok = await request(app)
        .post(`/api/v1/storefront/${slug}/orders`)
        .send({ ...baseCustomer, items: [{ productId, quantity: 1 }] });
      assert.equal(ok.status, 201);
    }
    const fourth = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({ ...baseCustomer, items: [{ productId, quantity: 1 }] });
    assert.equal(fourth.status, 400);

    // Unused token check
    assert.ok(token);
  });

  it('rejects non-string login/register/staff inputs, short passwords, invalid/reserved slugs, and rolls back failed registration', async () => {
    // NoSQL object injection in login
    const noSqlRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: { $ne: null }, password: 'Password123!' });
    assert.equal(noSqlRes.status, 400);

    // Short password in register
    const shortPw = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Short PW',
        slug: 'short-pw-ok',
        name: 'Admin',
        email: 'shortpw@example.com',
        password: '1234567',
      });
    assert.equal(shortPw.status, 400);

    // Invalid and reserved slugs
    for (const badSlug of ['ab', 'Bad_Slug', 'login', 'register', 'dashboard', 'products', 'orders', 'settings', 'admin', 'assets', 'store', 'storefront']) {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({
          businessName: 'Bad Slug Biz',
          slug: badSlug,
          name: 'Admin',
          email: `bad-${badSlug}@example.com`,
          password: 'Password123!',
        });
      assert.equal(res.status, 400, `Expected 400 for slug "${badSlug}"`);
    }

    // Registration transaction rollback if User.create fails
    mock.method(User, 'create', async () => {
      throw new Error('Simulated user failure');
    });
    const failReg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Rollback Biz',
        slug: 'rollback-reg',
        name: 'Admin',
        email: 'rbreg@example.com',
        password: 'Password123!',
      });
    assert.equal(failReg.status, 500);
    const leakedTenant = await Tenant.findOne({ slug: 'rollback-reg' });
    assert.equal(leakedTenant, null, 'Tenant must be rolled back if User creation fails');
    mock.restoreAll();

    // Staff create/update validation
    const { token } = await setupAdminAndProduct('sec-staff');
    const badStaff = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Worker', email: 'w@example.com', password: 'short' });
    assert.equal(badStaff.status, 400);

    const objStaff = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: { $ne: '' }, email: 'w2@example.com', password: 'Password123!' });
    assert.equal(objStaff.status, 400);

    const goodStaff = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Worker', email: 'w@example.com', password: 'Password123!' });
    assert.equal(goodStaff.status, 201);

    const badUpdate = await request(app)
      .patch(`/api/v1/business/staff/${goodStaff.body.staff.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: { $ne: '' } });
    assert.equal(badUpdate.status, 400);
  });

  it('validates product prices, purchase prices/quantities, duplicate SKU (409), and concurrent payment/create', async () => {
    const { token, supplierId, productId, slug } = await setupAdminAndProduct('sec-idx', 10);

    // Invalid product price
    const badProd = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Bad', SKU: 'BAD-1', sellingPrice: -5 });
    assert.equal(badProd.status, 400);

    const strProd = await request(app)
      .patch(`/api/v1/business/products/${productId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ sellingPrice: '100' });
    assert.equal(strProd.status, 400);

    // Duplicate SKU -> 409
    const dupSku = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Dup', SKU: `SKU-${slug}`, sellingPrice: 50 });
    assert.equal(dupSku.status, 409);

    // Invalid purchase quantity / price
    const badPur = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${token}`)
      .send({ supplierId, items: [{ productId, quantity: 1.5, purchasePrice: 10 }] });
    assert.equal(badPur.status, 400);

    // Concurrent payment/create returns same razorpayOrderId and creates only 1 PaymentTransaction
    const orderRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({
        customerName: 'Buyer',
        customerEmail: 'cp@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 1 }],
      });
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order.id;
    const orderToken = orderRes.body.order.accessToken;

    let createCount = 0;
    mock.method(razorpayClient, 'createClient', () => ({
      orders: {
        create: async () => {
          createCount += 1;
          return { id: `rzp_ord_conc_${createCount}` };
        },
      },
    }));

    const [p1, p2] = await Promise.all([
      request(app)
        .post(`/api/v1/storefront/${slug}/orders/${orderId}/payment/create`)
        .set('X-Order-Token', orderToken),
      request(app)
        .post(`/api/v1/storefront/${slug}/orders/${orderId}/payment/create`)
        .set('X-Order-Token', orderToken),
    ]);

    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(p1.body.razorpayOrderId, p2.body.razorpayOrderId);

    const txCount = await PaymentTransaction.countDocuments({ orderId });
    assert.equal(txCount, 1);
  });

  it('returns 400 on invalid ObjectId and hides 500 details and stack trace in production mode', async () => {
    const { token } = await setupAdminAndProduct('sec-err');

    const castRes = await request(app)
      .get('/api/v1/business/products/not-an-object-id')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(castRes.status, 400);

    process.env.NODE_ENV = 'production';
    mock.method(User, 'find', () => {
      throw new Error('Sensitive DB detail');
    });

    const prodErr = await request(app)
      .get('/api/v1/business/staff')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(prodErr.status, 500);
    assert.equal(prodErr.body.message, 'Something went wrong');
    assert.equal(prodErr.body.stack, undefined);
  });
});
