const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const Tenant = require('../src/models/Tenant');
const Product = require('../src/models/Product');
const Order = require('../src/models/Order');
const PaymentTransaction = require('../src/models/PaymentTransaction');
const secretService = require('../src/services/secretService');
const razorpayClient = require('../src/services/razorpayClient');

const KEY_SECRET = 'order_access_key_secret';
const WEBHOOK_SECRET = 'order_access_wh_secret';

function signVerify(razorpayOrderId, razorpayPaymentId, secret = KEY_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
}

async function setupStore(slug, quantity = 10) {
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
    razorpayKeyId: 'rzp_test_oa',
    razorpayKeySecretEncrypted: secretService.encryptSecret(KEY_SECRET),
    razorpayWebhookSecretEncrypted: secretService.encryptSecret(WEBHOOK_SECRET),
  });

  const supplierRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Supplier' });
  assert.equal(supplierRes.status, 201);

  const productRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Widget Alpha', SKU: `SKU-${slug}`, sellingPrice: 350 });
  assert.equal(productRes.status, 201);

  const productId = productRes.body.product.id;

  const purchaseRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId: supplierRes.body.supplier.id,
      items: [{ productId, quantity, purchasePrice: 150 }],
    });
  assert.equal(purchaseRes.status, 201);

  const receiveRes = await request(app)
    .post(`/api/v1/business/purchases/${purchaseRes.body.purchase.id}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(receiveRes.status, 200);

  return { token, tenantId, productId, slug };
}

async function createOrder(slug, productId, quantity = 2) {
  const res = await request(app)
    .post(`/api/v1/storefront/${slug}/orders`)
    .send({
      customerName: 'Jane Doe',
      customerEmail: 'jane@example.com',
      customerPhone: '9876543210',
      deliveryAddress: '42 Secret Lane, Mumbai',
      items: [{ productId, quantity }],
    });
  assert.equal(res.status, 201);
  return res.body.order;
}

describe('Order access token & public order status tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    mock.restoreAll();
    await clearDatabase();
  });

  after(async () => {
    mock.restoreAll();
    await teardownTestDB();
  });

  it('stores only SHA-256 hash in DB, returns raw token once, and hides private fields and accessTokenHash from business routes', async () => {
    const { token, productId, slug } = await setupStore('oa-hash');
    const order = await createOrder(slug, productId, 2);

    assert.ok(order.accessToken);
    assert.equal(typeof order.accessToken, 'string');
    assert.equal(order.accessToken.length, 64);

    // DB stores only hash
    const rawOrder = await Order.collection.findOne({ _id: order._id || new (require('mongoose').Types.ObjectId)(order.id) });
    assert.ok(rawOrder.accessTokenHash);
    assert.notEqual(rawOrder.accessTokenHash, order.accessToken);
    const expectedHash = crypto.createHash('sha256').update(order.accessToken).digest('hex');
    assert.equal(rawOrder.accessTokenHash, expectedHash);

    // Correct token works for GET status
    const statusRes = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${order.id}`)
      .set('X-Order-Token', order.accessToken);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers['cache-control'], 'no-store');
    assert.equal(statusRes.body.order.id, order.id);
    assert.equal(statusRes.body.order.status, 'PENDING_PAYMENT');
    assert.equal(statusRes.body.order.customerName, 'Jane Doe');
    assert.equal(statusRes.body.order.customerEmail, 'jane@example.com');
    assert.equal(statusRes.body.order.totalAmount, 700);
    assert.equal(statusRes.body.order.paymentNeedsReview, false);
    assert.equal(statusRes.body.order.items[0].name, 'Widget Alpha');
    assert.equal(statusRes.body.order.items[0].quantity, 2);
    assert.equal(statusRes.body.order.items[0].price, 350);

    // Private fields never appear
    const statusJson = JSON.stringify(statusRes.body);
    assert.equal(statusJson.includes('9876543210'), false);
    assert.equal(statusJson.includes('Secret Lane'), false);
    assert.equal(statusJson.includes('accessTokenHash'), false);
    assert.equal(statusJson.includes(order.accessToken), false);

    // Business order routes never return accessTokenHash
    const listRes = await request(app)
      .get('/api/v1/business/orders')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(listRes.status, 200);
    assert.equal(JSON.stringify(listRes.body).includes('accessTokenHash'), false);

    const detailRes = await request(app)
      .get(`/api/v1/business/orders/${order.id}`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(detailRes.status, 200);
    assert.equal(JSON.stringify(detailRes.body).includes('accessTokenHash'), false);
  });

  it('returns 404 for missing, wrong, another-order token, invalid ID, and wrong store slug on view, cancel, and payment/create', async () => {
    const storeA = await setupStore('oa-store-a');
    const storeB = await setupStore('oa-store-b');
    const order1 = await createOrder(storeA.slug, storeA.productId, 1);
    const order2 = await createOrder(storeA.slug, storeA.productId, 1);

    const cases = [
      { label: 'missing token', slug: storeA.slug, id: order1.id, hdr: null },
      { label: 'wrong token', slug: storeA.slug, id: order1.id, hdr: 'bad-token-value' },
      { label: 'other order token', slug: storeA.slug, id: order1.id, hdr: order2.accessToken },
      { label: 'invalid order id', slug: storeA.slug, id: 'not-a-valid-id', hdr: order1.accessToken },
      { label: 'other store slug', slug: storeB.slug, id: order1.id, hdr: order1.accessToken },
    ];

    for (const c of cases) {
      const getReq = request(app).get(`/api/v1/storefront/${c.slug}/orders/${c.id}`);
      if (c.hdr) getReq.set('X-Order-Token', c.hdr);
      const getRes = await getReq;
      assert.equal(getRes.status, 404, `GET failed for ${c.label}: got ${getRes.status}`);

      const cancelReq = request(app).post(`/api/v1/storefront/${c.slug}/orders/${c.id}/cancel`);
      if (c.hdr) cancelReq.set('X-Order-Token', c.hdr);
      const cancelRes = await cancelReq;
      assert.equal(cancelRes.status, 404, `cancel failed for ${c.label}: got ${cancelRes.status}`);

      const payReq = request(app).post(`/api/v1/storefront/${c.slug}/orders/${c.id}/payment/create`);
      if (c.hdr) payReq.set('X-Order-Token', c.hdr);
      const payRes = await payReq;
      assert.equal(payRes.status, 404, `payment/create failed for ${c.label}: got ${payRes.status}`);
    }
  });

  it('returns 404 for an order with no accessTokenHash in DB', async () => {
    const { tenantId, productId, slug } = await setupStore('oa-nohash');
    const legacyOrder = await Order.create({
      tenantId,
      customerName: 'Legacy',
      customerEmail: 'legacy@example.com',
      customerPhone: '1111111111',
      deliveryAddress: 'Old St',
      items: [{ productId, quantity: 1, sellingPrice: 350 }],
      totalAmount: 350,
      status: 'PENDING_PAYMENT',
      expiresAt: new Date(Date.now() + 60000),
    });

    const res = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${legacyOrder._id}`)
      .set('X-Order-Token', 'any-token');
    assert.equal(res.status, 404);
  });

  it('shows past-due PENDING_PAYMENT order as EXPIRED without changing DB, and sets paymentNeedsReview for MANUAL_RESOLUTION', async () => {
    const { tenantId, productId, slug } = await setupStore('oa-exp-mr');
    const order = await createOrder(slug, productId, 1);

    await Order.findByIdAndUpdate(order.id, { expiresAt: new Date(Date.now() - 5000) });

    const expRes = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${order.id}`)
      .set('X-Order-Token', order.accessToken);
    assert.equal(expRes.status, 200);
    assert.equal(expRes.body.order.status, 'EXPIRED');
    assert.equal(expRes.body.order.paymentNeedsReview, false);

    // DB status must remain PENDING_PAYMENT
    const dbOrder = await Order.findById(order.id);
    assert.equal(dbOrder.status, 'PENDING_PAYMENT');

    await PaymentTransaction.create({
      tenantId,
      orderId: order.id,
      razorpayOrderId: 'rzp_ord_mr',
      amount: 350,
      currency: 'INR',
      status: 'MANUAL_RESOLUTION',
    });

    const mrRes = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${order.id}`)
      .set('X-Order-Token', order.accessToken);
    assert.equal(mrRes.status, 200);
    assert.equal(mrRes.body.order.paymentNeedsReview, true);
  });

  it('shows deactivated product name in old orders and falls back to Product if deleted', async () => {
    const { token, productId, slug } = await setupStore('oa-deact');
    const order = await createOrder(slug, productId, 1);

    // Deactivate product
    const deactRes = await request(app)
      .patch(`/api/v1/business/products/${productId}/deactivate`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(deactRes.status, 200);

    const statusRes1 = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${order.id}`)
      .set('X-Order-Token', order.accessToken);
    assert.equal(statusRes1.status, 200);
    assert.equal(statusRes1.body.order.items[0].name, 'Widget Alpha');

    // Delete product completely
    await Product.deleteOne({ _id: productId });

    const statusRes2 = await request(app)
      .get(`/api/v1/storefront/${slug}/orders/${order.id}`)
      .set('X-Order-Token', order.accessToken);
    assert.equal(statusRes2.status, 200);
    assert.equal(statusRes2.body.order.items[0].name, 'Product');
  });

  it('verify works without X-Order-Token but fails when payment belongs to a different orderId', async () => {
    const { tenantId, productId, slug } = await setupStore('oa-verify');
    const order1 = await createOrder(slug, productId, 1);
    const order2 = await createOrder(slug, productId, 1);

    await PaymentTransaction.create({
      tenantId,
      orderId: order1.id,
      razorpayOrderId: 'rzp_ord_mismatch',
      amount: 350,
      currency: 'INR',
      status: 'CREATED',
    });

    // Mismatched orderId in URL must fail
    const mismatchRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders/${order2.id}/payment/verify`)
      .send({
        razorpay_order_id: 'rzp_ord_mismatch',
        razorpay_payment_id: 'pay_1',
        razorpay_signature: signVerify('rzp_ord_mismatch', 'pay_1'),
      });
    assert.equal(mismatchRes.status, 404);

    // Matching orderId without X-Order-Token succeeds
    const okRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders/${order1.id}/payment/verify`)
      .send({
        razorpay_order_id: 'rzp_ord_mismatch',
        razorpay_payment_id: 'pay_1',
        razorpay_signature: signVerify('rzp_ord_mismatch', 'pay_1'),
      });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.status, 'PAID');
  });
});
