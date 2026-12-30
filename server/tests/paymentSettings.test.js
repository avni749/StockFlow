const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
  TEST_PAYMENT_SECRETS_KEY,
} = require('./setup');

const Tenant = require('../src/models/Tenant');
const Order = require('../src/models/Order');
const PaymentTransaction = require('../src/models/PaymentTransaction');
const InventoryState = require('../src/models/InventoryState');

async function registerAdmin(businessName, slug, email, password = 'Password123!') {
  const regRes = await request(app)
    .post('/api/v1/auth/register')
    .send({
      businessName,
      slug,
      name: `${businessName} Admin`,
      email,
      password,
    });
  assert.equal(regRes.status, 201);

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .send({ email, password });
  assert.equal(loginRes.status, 200);

  return {
    token: loginRes.body.token,
    tenantId: loginRes.body.tenantId,
    slug,
  };
}

async function createProductWithStock(token, quantity = 5) {
  const supplierRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Test Supplier' });
  assert.equal(supplierRes.status, 201);

  const productRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Gadget', SKU: `SKU-${Date.now()}-${Math.random()}`, sellingPrice: 499 });
  assert.equal(productRes.status, 201);

  const purchaseRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId: supplierRes.body.supplier.id,
      items: [{ productId: productRes.body.product.id, quantity, purchasePrice: 200 }],
    });
  assert.equal(purchaseRes.status, 201);

  const receiveRes = await request(app)
    .post(`/api/v1/business/purchases/${purchaseRes.body.purchase.id}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(receiveRes.status, 200);

  return productRes.body.product.id;
}

describe('Razorpay payment settings & secret encryption tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    process.env.PAYMENT_SECRETS_KEY = TEST_PAYMENT_SECRETS_KEY;
    mock.restoreAll();
    await clearDatabase();
  });

  after(async () => {
    mock.restoreAll();
    await teardownTestDB();
  });

  it('encrypts and decrypts secrets with unique IVs and rejects tampered data', () => {
    const secretService = require('../src/services/secretService');
    const plain = 'rzp_secret_abc123';

    const enc1 = secretService.encryptSecret(plain);
    const enc2 = secretService.encryptSecret(plain);

    assert.notEqual(enc1, plain);
    assert.notEqual(enc1, enc2, 'Each encryption must use a fresh random IV');
    assert.equal(secretService.decryptSecret(enc1), plain);
    assert.equal(secretService.decryptSecret(enc2), plain);

    // Tamper with IV, auth tag, and ciphertext separately
    const parts = enc1.split(':');

    const badIv = Buffer.from(parts[1], 'base64');
    badIv[0] ^= 0xff;
    assert.throws(() =>
      secretService.decryptSecret([parts[0], badIv.toString('base64'), parts[2], parts[3]].join(':'))
    );

    const badTag = Buffer.from(parts[2], 'base64');
    badTag[0] ^= 0xff;
    assert.throws(() =>
      secretService.decryptSecret([parts[0], parts[1], badTag.toString('base64'), parts[3]].join(':'))
    );

    const badCipher = Buffer.from(parts[3], 'base64');
    badCipher[0] ^= 0xff;
    assert.throws(() =>
      secretService.decryptSecret([parts[0], parts[1], parts[2], badCipher.toString('base64')].join(':'))
    );
  });

  it('returns 403 when STAFF accesses Razorpay settings routes', async () => {
    const admin = await registerAdmin('Staff Check', 'staff-check', 'admin-sc@example.com');

    const staffRes = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ name: 'Worker', email: 'worker-sc@example.com', password: 'Password123!' });
    assert.equal(staffRes.status, 201);

    const staffLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'worker-sc@example.com', password: 'Password123!' });
    assert.equal(staffLogin.status, 200);
    const staffToken = staffLogin.body.token;

    const getRes = await request(app)
      .get('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(getRes.status, 403);

    const putRes = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ keyId: 'rzp_test_1', keySecret: 'sec1', webhookSecret: 'wh1' });
    assert.equal(putRes.status, 403);

    const testRes = await request(app)
      .post('/api/v1/business/payments/razorpay/test')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(testRes.status, 403);
  });

  it('isolates Razorpay settings between tenants, hides secrets from responses and DB, and rejects live keys', async () => {
    const bizA = await registerAdmin('Biz A', 'biz-a', 'a-rzp@example.com');
    const bizB = await registerAdmin('Biz B', 'biz-b', 'b-rzp@example.com');

    // Live key rejected
    const liveRes = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ keyId: 'rzp_live_123', keySecret: 'secA', webhookSecret: 'whA' });
    assert.equal(liveRes.status, 400);

    // Save valid test keys for Biz A
    const putRes = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ keyId: ' rzp_test_bizA ', keySecret: ' plain_secret_A ', webhookSecret: ' plain_wh_A ' });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.body.keyId, 'rzp_test_bizA');
    assert.equal(putRes.body.keySecretSet, true);
    assert.equal(putRes.body.webhookSecretSet, true);
    assert.ok(putRes.body.webhookUrl.endsWith('/api/v1/webhooks/razorpay'));

    // Response must never contain plain or encrypted secret
    const putJson = JSON.stringify(putRes.body);
    assert.equal(putJson.includes('plain_secret_A'), false);
    assert.equal(putJson.includes('plain_wh_A'), false);

    const getARes = await request(app)
      .get('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(getARes.status, 200);
    const getAJson = JSON.stringify(getARes.body);
    assert.equal(getAJson.includes('plain_secret_A'), false);
    assert.equal(getAJson.includes('plain_wh_A'), false);
    assert.equal(getARes.body.keyId, 'rzp_test_bizA');

    // Biz B cannot see Biz A's settings
    const getBRes = await request(app)
      .get('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${bizB.token}`);
    assert.equal(getBRes.status, 200);
    assert.equal(getBRes.body.keyId, null);
    assert.equal(getBRes.body.keySecretSet, false);
    assert.equal(getBRes.body.webhookSecretSet, false);

    // Public storefront hides secrets and shows paymentsEnabled: true
    const sfRes = await request(app).get('/api/v1/storefront/biz-a');
    assert.equal(sfRes.status, 200);
    assert.equal(sfRes.body.storefront.paymentsEnabled, true);
    const sfJson = JSON.stringify(sfRes.body);
    assert.equal(sfJson.includes('plain_secret_A'), false);
    assert.equal(sfJson.includes('plain_wh_A'), false);

    // DB must not contain plain-text secrets
    const rawTenant = await Tenant.collection.findOne({ slug: 'biz-a' });
    assert.equal(rawTenant.razorpayKeySecret, undefined);
    assert.equal(rawTenant.razorpayWebhookSecret, undefined);
    assert.ok(rawTenant.razorpayKeySecretEncrypted);
    assert.ok(rawTenant.razorpayWebhookSecretEncrypted);
    assert.notEqual(rawTenant.razorpayKeySecretEncrypted, 'plain_secret_A');
    assert.notEqual(rawTenant.razorpayWebhookSecretEncrypted, 'plain_wh_A');
  });

  it('refuses to change keys (409) while an unexpired PENDING_PAYMENT order has a CREATED payment', async () => {
    const biz = await registerAdmin('Conflict Biz', 'conflict-biz', 'conflict@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    const saveRes = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_old', keySecret: 'sec_old', webhookSecret: 'wh_old' });
    assert.equal(saveRes.status, 200);

    const orderRes = await request(app)
      .post('/api/v1/storefront/conflict-biz/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 1 }],
      });
    assert.equal(orderRes.status, 201);

    await PaymentTransaction.create({
      tenantId: biz.tenantId,
      orderId: orderRes.body.order.id,
      razorpayOrderId: 'order_rzp_pending',
      amount: 499,
      currency: 'INR',
      status: 'CREATED',
    });

    const updateRes = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_new', keySecret: 'sec_new', webhookSecret: 'wh_new' });
    assert.equal(updateRes.status, 409);
  });

  it('unconfigured store returns paymentsEnabled: false and createOrder reserves no stock', async () => {
    const biz = await registerAdmin('Unconf Biz', 'unconf-biz', 'unconf@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    const sfRes = await request(app).get('/api/v1/storefront/unconf-biz');
    assert.equal(sfRes.status, 200);
    assert.equal(sfRes.body.storefront.paymentsEnabled, false);

    const orderRes = await request(app)
      .post('/api/v1/storefront/unconf-biz/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 2 }],
      });
    assert.equal(orderRes.status, 400);

    const state = await InventoryState.findOne({ tenantId: biz.tenantId, productId });
    assert.equal(state.available, 5);
    assert.equal(state.reserved, 0);
  });

  it('tests Razorpay connection success (200) and failure (400) with fake client', async () => {
    const razorpayClient = require('../src/services/razorpayClient');
    const biz = await registerAdmin('Test Conn', 'test-conn', 'conn@example.com');

    await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_conn', keySecret: 'conn_secret', webhookSecret: 'conn_wh' });

    mock.method(razorpayClient, 'createClient', (keyId, keySecret) => {
      assert.equal(keyId, 'rzp_test_conn');
      assert.equal(keySecret, 'conn_secret');
      return {
        orders: {
          all: async () => ({ items: [] }),
        },
      };
    });

    const okRes = await request(app)
      .post('/api/v1/business/payments/razorpay/test')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);

    mock.restoreAll();
    mock.method(razorpayClient, 'createClient', () => ({
      orders: {
        all: async () => {
          throw { statusCode: 401, error: { description: 'Authentication failed' } };
        },
      },
    }));

    const failRes = await request(app)
      .post('/api/v1/business/payments/razorpay/test')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(failRes.status, 400);
    assert.equal(JSON.stringify(failRes.body).includes('conn_secret'), false);
  });

  it('createPayment sends decrypted key and amount in paise, and SDK error returns 502 keeping reserved stock', async () => {
    const razorpayClient = require('../src/services/razorpayClient');
    const biz = await registerAdmin('Create Pay', 'create-pay', 'cpay@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_cpay', keySecret: 'cpay_secret', webhookSecret: 'cpay_wh' });

    const orderRes = await request(app)
      .post('/api/v1/storefront/create-pay/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 2 }],
      });
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order.id;
    const orderToken = orderRes.body.order.accessToken;

    // SDK error returns 502 and keeps reserved stock
    mock.method(razorpayClient, 'createClient', () => ({
      orders: {
        create: async () => {
          throw { statusCode: 401, error: { description: 'bad key' } };
        },
      },
    }));

    const errPayRes = await request(app)
      .post(`/api/v1/storefront/create-pay/orders/${orderId}/payment/create`)
      .set('X-Order-Token', orderToken);
    assert.equal(errPayRes.status, 502);
    assert.equal(errPayRes.body.message, 'Could not start the payment. Please try again.');

    const stateAfterErr = await InventoryState.findOne({ tenantId: biz.tenantId, productId });
    assert.equal(stateAfterErr.available, 3);
    assert.equal(stateAfterErr.reserved, 2);

    // Success sends decrypted key and amount in paise (2 * 499 = 998 -> 99800 paise)
    mock.restoreAll();
    let capturedCreateArgs = null;
    mock.method(razorpayClient, 'createClient', (keyId, keySecret) => {
      assert.equal(keyId, 'rzp_test_cpay');
      assert.equal(keySecret, 'cpay_secret');
      return {
        orders: {
          create: async (args) => {
            capturedCreateArgs = args;
            return { id: 'order_rzp_fake_1' };
          },
        },
      };
    });

    const okPayRes = await request(app)
      .post(`/api/v1/storefront/create-pay/orders/${orderId}/payment/create`)
      .set('X-Order-Token', orderToken);
    assert.equal(okPayRes.status, 200);
    assert.equal(capturedCreateArgs.amount, 99800);
    assert.equal(okPayRes.body.razorpayOrderId, 'order_rzp_fake_1');
  });

  it('handles missing PAYMENT_SECRETS_KEY: saving fails clearly, paymentsEnabled is false, and no stock is reserved', async () => {
    const biz = await registerAdmin('No Key', 'no-key', 'nokey@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    // Save while key is valid
    const saveOk = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_nk', keySecret: 'nk_sec', webhookSecret: 'nk_wh' });
    assert.equal(saveOk.status, 200);

    // Remove PAYMENT_SECRETS_KEY
    delete process.env.PAYMENT_SECRETS_KEY;

    const saveFail = await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_nk2', keySecret: 'nk_sec2', webhookSecret: 'nk_wh2' });
    assert.equal(saveFail.status, 500);
    assert.match(saveFail.body.message, /PAYMENT_SECRETS_KEY/i);

    const sfRes = await request(app).get('/api/v1/storefront/no-key');
    assert.equal(sfRes.status, 200);
    assert.equal(sfRes.body.storefront.paymentsEnabled, false);

    const orderRes = await request(app)
      .post('/api/v1/storefront/no-key/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 1 }],
      });
    assert.equal(orderRes.status, 400);

    const state = await InventoryState.findOne({ tenantId: biz.tenantId, productId });
    assert.equal(state.available, 5);
    assert.equal(state.reserved, 0);
  });

  it('returns 400 for malformed signatures on verify and webhook', async () => {
    const biz = await registerAdmin('Bad Sig', 'bad-sig', 'badsig@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_sig', keySecret: 'sig_sec', webhookSecret: 'sig_wh' });

    const orderRes = await request(app)
      .post('/api/v1/storefront/bad-sig/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 1 }],
      });
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order.id;

    await PaymentTransaction.create({
      tenantId: biz.tenantId,
      orderId,
      razorpayOrderId: 'order_rzp_badsig',
      amount: 499,
      currency: 'INR',
      status: 'CREATED',
    });

    const verifyMalformed = await request(app)
      .post(`/api/v1/storefront/bad-sig/orders/${orderId}/payment/verify`)
      .send({
        razorpay_order_id: 'order_rzp_badsig',
        razorpay_payment_id: 'pay_123',
        razorpay_signature: 'not-valid-hex!',
      });
    assert.equal(verifyMalformed.status, 400);

    const webhookMalformed = await request(app)
      .post('/api/v1/webhooks/razorpay')
      .set('x-razorpay-signature', 'zzzz_short')
      .send({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_123', order_id: 'order_rzp_badsig' } } },
      });
    assert.equal(webhookMalformed.status, 400);
  });

  it('cancels an order and releases stock even when PAYMENT_SECRETS_KEY is missing', async () => {
    const biz = await registerAdmin('Cancel Unconf', 'cancel-unconf', 'cancelunconf@example.com');
    const productId = await createProductWithStock(biz.token, 5);

    await request(app)
      .put('/api/v1/business/payments/razorpay')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ keyId: 'rzp_test_cu', keySecret: 'cu_sec', webhookSecret: 'cu_wh' });

    const orderRes = await request(app)
      .post('/api/v1/storefront/cancel-unconf/orders')
      .send({
        customerName: 'Buyer',
        customerEmail: 'buyer@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 2 }],
      });
    assert.equal(orderRes.status, 201);

    delete process.env.PAYMENT_SECRETS_KEY;

    const cancelRes = await request(app)
      .post(`/api/v1/storefront/cancel-unconf/orders/${orderRes.body.order.id}/cancel`)
      .set('X-Order-Token', orderRes.body.order.accessToken);
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.status, 'CANCELLED');

    const state = await InventoryState.findOne({ tenantId: biz.tenantId, productId });
    assert.equal(state.available, 5);
    assert.equal(state.reserved, 0);
  });
});
