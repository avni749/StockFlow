const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const Tenant = require('../src/models/Tenant');
const PaymentTransaction = require('../src/models/PaymentTransaction');
const secretService = require('../src/services/secretService');

async function setupBusiness(slug) {
  const regRes = await request(app)
    .post('/api/v1/auth/register')
    .send({
      businessName: `Biz ${slug}`,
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
    razorpayKeyId: 'rzp_test_rev',
    razorpayKeySecretEncrypted: secretService.encryptSecret('rev_key_sec'),
    razorpayWebhookSecretEncrypted: secretService.encryptSecret('rev_wh_sec'),
  });

  const supRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Sup' });
  assert.equal(supRes.status, 201);

  const prodRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Item', SKU: `SKU-${slug}`, sellingPrice: 250 });
  assert.equal(prodRes.status, 201);

  const purRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId: supRes.body.supplier.id,
      items: [{ productId: prodRes.body.product.id, quantity: 10, purchasePrice: 100 }],
    });
  assert.equal(purRes.status, 201);

  const recRes = await request(app)
    .post(`/api/v1/business/purchases/${purRes.body.purchase.id}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(recRes.status, 200);

  return { token, tenantId, productId: prodRes.body.product.id, slug };
}

async function createOrder(slug, productId) {
  const res = await request(app)
    .post(`/api/v1/storefront/${slug}/orders`)
    .send({
      customerName: 'Buyer',
      customerEmail: 'buyer@example.com',
      customerPhone: '9999999999',
      deliveryAddress: '123 Main St',
      items: [{ productId, quantity: 1 }],
    });
  assert.equal(res.status, 201);
  return res.body.order;
}

describe('Business orders paymentNeedsReview and tenant isolation tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('sets paymentNeedsReview in order list/details, filters by paymentNeedsReview=true, and prefers MANUAL_RESOLUTION payment', async () => {
    const biz = await setupBusiness('rev-biz');
    const orderNormal = await createOrder(biz.slug, biz.productId);
    const orderReview = await createOrder(biz.slug, biz.productId);

    await PaymentTransaction.create({
      tenantId: biz.tenantId,
      orderId: orderNormal.id,
      razorpayOrderId: 'rzp_norm_1',
      amount: 250,
      currency: 'INR',
      status: 'SUCCESS',
    });

    // Multiple payments on orderReview: older CREATED + newer MANUAL_RESOLUTION (or CREATED created later)
    await PaymentTransaction.create({
      tenantId: biz.tenantId,
      orderId: orderReview.id,
      razorpayOrderId: 'rzp_rev_manual',
      razorpayPaymentId: 'pay_manual_1',
      amount: 250,
      currency: 'INR',
      status: 'MANUAL_RESOLUTION',
    });
    await PaymentTransaction.create({
      tenantId: biz.tenantId,
      orderId: orderReview.id,
      razorpayOrderId: 'rzp_rev_created_later',
      amount: 250,
      currency: 'INR',
      status: 'CREATED',
    });

    // List all orders
    const listRes = await request(app)
      .get('/api/v1/business/orders')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.orders.length, 2);

    const foundNormal = listRes.body.orders.find((o) => o._id === orderNormal.id);
    const foundReview = listRes.body.orders.find((o) => o._id === orderReview.id);
    assert.equal(foundNormal.paymentNeedsReview, false);
    assert.equal(foundReview.paymentNeedsReview, true);

    // Filter by paymentNeedsReview=true
    const filteredRes = await request(app)
      .get('/api/v1/business/orders?paymentNeedsReview=true')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(filteredRes.status, 200);
    assert.equal(filteredRes.body.orders.length, 1);
    assert.equal(filteredRes.body.orders[0]._id, orderReview.id);
    assert.equal(filteredRes.body.orders[0].paymentNeedsReview, true);

    // Order details shows paymentNeedsReview and selects the MANUAL_RESOLUTION payment
    const detailRes = await request(app)
      .get(`/api/v1/business/orders/${orderReview.id}`)
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.paymentNeedsReview, true);
    assert.equal(detailRes.body.payment.status, 'MANUAL_RESOLUTION');
    assert.equal(detailRes.body.payment.razorpayOrderId, 'rzp_rev_manual');
  });

  it('enforces tenant isolation on business order list, filter, and details', async () => {
    const bizA = await setupBusiness('rev-iso-a');
    const bizB = await setupBusiness('rev-iso-b');

    const orderA = await createOrder(bizA.slug, bizA.productId);
    await PaymentTransaction.create({
      tenantId: bizA.tenantId,
      orderId: orderA.id,
      razorpayOrderId: 'rzp_iso_a',
      amount: 250,
      currency: 'INR',
      status: 'MANUAL_RESOLUTION',
    });

    const listB = await request(app)
      .get('/api/v1/business/orders?paymentNeedsReview=true')
      .set('Authorization', `Bearer ${bizB.token}`);
    assert.equal(listB.status, 200);
    assert.equal(listB.body.orders.length, 0);

    const detailB = await request(app)
      .get(`/api/v1/business/orders/${orderA.id}`)
      .set('Authorization', `Bearer ${bizB.token}`);
    assert.equal(detailB.status, 404);
  });
});
