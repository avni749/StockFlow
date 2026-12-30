const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const Tenant = require('../src/models/Tenant');
const Order = require('../src/models/Order');
const PaymentTransaction = require('../src/models/PaymentTransaction');
const InventoryState = require('../src/models/InventoryState');
const InventoryMovement = require('../src/models/InventoryMovement');
const { processExpiredReservations } = require('../src/services/schedulerService');
const secretService = require('../src/services/secretService');

const KEY_SECRET = 'test_razorpay_key_secret';
const WEBHOOK_SECRET = 'test_razorpay_webhook_secret';

function signVerify(razorpayOrderId, razorpayPaymentId, secret = KEY_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
}

function signWebhook(body, secret = WEBHOOK_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(body))
    .digest('hex');
}

async function setupStoreWithStock(slug, quantity) {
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
    razorpayKeyId: 'rzp_test_123',
    razorpayKeySecretEncrypted: secretService.encryptSecret(KEY_SECRET),
    razorpayWebhookSecretEncrypted: secretService.encryptSecret(WEBHOOK_SECRET),
  });

  const supplierRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Main Supplier' });
  assert.equal(supplierRes.status, 201);

  const productRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Test Product', SKU: `SKU-${slug}`, sellingPrice: 500 });
  assert.equal(productRes.status, 201);

  const supplierId = supplierRes.body.supplier.id;
  const productId = productRes.body.product.id;

  const purchaseRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId,
      items: [{ productId, quantity, purchasePrice: 200 }],
    });
  assert.equal(purchaseRes.status, 201);

  const receiveRes = await request(app)
    .post(`/api/v1/business/purchases/${purchaseRes.body.purchase.id}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(receiveRes.status, 200);

  return { token, tenantId, productId, slug };
}

async function placeOrder(slug, productId, quantity, email = 'buyer@example.com') {
  return request(app)
    .post(`/api/v1/storefront/${slug}/orders`)
    .send({
      customerName: 'Buyer',
      customerEmail: email,
      customerPhone: '9999999999',
      deliveryAddress: '123 Test St',
      items: [{ productId, quantity }],
    });
}

async function createTxForOrder(tenantId, orderId, amount, rzpOrderId) {
  return PaymentTransaction.create({
    tenantId,
    orderId,
    razorpayOrderId: rzpOrderId,
    amount,
    currency: 'INR',
    status: 'CREATED',
  });
}

async function sendWebhook(event, rzpOrderId, rzpPaymentId = 'pay_test_1') {
  const payload = {
    event,
    payload: {
      payment: {
        entity: {
          id: rzpPaymentId,
          order_id: rzpOrderId,
        },
      },
    },
  };
  return request(app)
    .post('/api/v1/webhooks/razorpay')
    .set('x-razorpay-signature', signWebhook(payload))
    .send(payload);
}

async function sendVerify(slug, orderId, rzpOrderId, rzpPaymentId = 'pay_test_1') {
  return request(app)
    .post(`/api/v1/storefront/${slug}/orders/${orderId}/payment/verify`)
    .send({
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: signVerify(rzpOrderId, rzpPaymentId),
    });
}

async function assertStock(tenantId, productId, expectedTotal, expected = {}) {
  const state = await InventoryState.findOne({ tenantId, productId });
  assert.ok(state, 'InventoryState should exist');
  assert.equal(
    state.available + state.reserved + state.sold,
    expectedTotal,
    `Invariant failed: ${state.available} + ${state.reserved} + ${state.sold} !== ${expectedTotal}`
  );
  if (expected.available !== undefined) assert.equal(state.available, expected.available);
  if (expected.reserved !== undefined) assert.equal(state.reserved, expected.reserved);
  if (expected.sold !== undefined) assert.equal(state.sold, expected.sold);
}

describe('StockFlow payment, webhook, expiry, and concurrency tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('1. payment fails then order expires: releases stock once even with another customer reserved', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('fail-expire', 10);

    // Buyer 1 reserves 4, Buyer 2 reserves 3
    const order1Res = await placeOrder(slug, productId, 4, 'b1@example.com');
    assert.equal(order1Res.status, 201);
    const order1Id = order1Res.body.order.id;

    const order2Res = await placeOrder(slug, productId, 3, 'b2@example.com');
    assert.equal(order2Res.status, 201);

    await createTxForOrder(tenantId, order1Id, 2000, 'rzp_ord_fail_exp');

    // Payment fails for Buyer 1
    const failRes = await sendWebhook('payment.failed', 'rzp_ord_fail_exp', 'pay_fail_1');
    assert.equal(failRes.status, 200);

    // Stock must STILL be reserved (Buyer 1: 4 + Buyer 2: 3 = 7 reserved, 3 available)
    await assertStock(tenantId, productId, 10, { available: 3, reserved: 7, sold: 0 });

    // Expire Buyer 1's order
    await Order.findByIdAndUpdate(order1Id, { expiresAt: new Date(Date.now() - 1000) });
    await processExpiredReservations();

    const expiredOrder1 = await Order.findById(order1Id);
    assert.equal(expiredOrder1.status, 'EXPIRED');

    // Only Buyer 1's 4 units released; Buyer 2's 3 units remain reserved
    await assertStock(tenantId, productId, 10, { available: 7, reserved: 3, sold: 0 });

    const releaseMovements = await InventoryMovement.find({
      tenantId,
      productId,
      type: 'ORDER_RELEASED',
      reference: order1Id,
    });
    assert.equal(releaseMovements.length, 1);
  });

  it('2. payment fails then retry succeeds on same Razorpay order: stock is sold once', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('fail-retry', 10);

    const orderRes = await placeOrder(slug, productId, 3);
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order.id;

    await createTxForOrder(tenantId, orderId, 1500, 'rzp_ord_retry');

    const failRes = await sendWebhook('payment.failed', 'rzp_ord_retry', 'pay_fail_1');
    assert.equal(failRes.status, 200);

    await assertStock(tenantId, productId, 10, { available: 7, reserved: 3, sold: 0 });

    // Retry succeeds via verifyPayment on the same Razorpay order
    const verifyRes = await sendVerify(slug, orderId, 'rzp_ord_retry', 'pay_retry_ok');
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.status, 'PAID');

    const order = await Order.findById(orderId);
    assert.equal(order.status, 'PAID');

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_retry' });
    assert.equal(tx.status, 'SUCCESS');

    await assertStock(tenantId, productId, 10, { available: 7, reserved: 0, sold: 3 });

    const soldMovements = await InventoryMovement.find({
      tenantId,
      productId,
      type: 'ORDER_SOLD',
      reference: orderId,
    });
    assert.equal(soldMovements.length, 1);
  });

  it('3. verify and webhook arrive together: neither returns 500 and stock is sold once', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('concurrent-pay', 10);

    const orderRes = await placeOrder(slug, productId, 4);
    assert.equal(orderRes.status, 201);
    const orderId = orderRes.body.order.id;

    await createTxForOrder(tenantId, orderId, 2000, 'rzp_ord_conc');

    const [verifyRes, webhookRes] = await Promise.all([
      sendVerify(slug, orderId, 'rzp_ord_conc', 'pay_conc_1'),
      sendWebhook('payment.captured', 'rzp_ord_conc', 'pay_conc_1'),
    ]);

    assert.notEqual(verifyRes.status, 500, `verify returned 500: ${JSON.stringify(verifyRes.body)}`);
    assert.notEqual(webhookRes.status, 500, `webhook returned 500: ${JSON.stringify(webhookRes.body)}`);
    assert.equal(verifyRes.status, 200);
    assert.equal(webhookRes.status, 200);

    const order = await Order.findById(orderId);
    assert.equal(order.status, 'PAID');

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_conc' });
    assert.equal(tx.status, 'SUCCESS');

    await assertStock(tenantId, productId, 10, { available: 6, reserved: 0, sold: 4 });

    const soldMovements = await InventoryMovement.find({
      tenantId,
      productId,
      type: 'ORDER_SOLD',
      reference: orderId,
    });
    assert.equal(soldMovements.length, 1);
  });

  it('4. verify succeeds then webhook arrives, and reverse order: both return 200, stays SUCCESS, sold once', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('seq-pay', 10);

    // Order A: verify first, then webhook
    const orderARes = await placeOrder(slug, productId, 2, 'a@example.com');
    const orderAId = orderARes.body.order.id;
    await createTxForOrder(tenantId, orderAId, 1000, 'rzp_ord_seq_a');

    const verifyA = await sendVerify(slug, orderAId, 'rzp_ord_seq_a', 'pay_seq_a');
    assert.equal(verifyA.status, 200);
    const webhookA = await sendWebhook('payment.captured', 'rzp_ord_seq_a', 'pay_seq_a');
    assert.equal(webhookA.status, 200);

    const txA = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_seq_a' });
    assert.equal(txA.status, 'SUCCESS');
    await assertStock(tenantId, productId, 10, { available: 8, reserved: 0, sold: 2 });

    // Order B: webhook first, then verify
    const orderBRes = await placeOrder(slug, productId, 3, 'b@example.com');
    const orderBId = orderBRes.body.order.id;
    await createTxForOrder(tenantId, orderBId, 1500, 'rzp_ord_seq_b');

    const webhookB = await sendWebhook('payment.captured', 'rzp_ord_seq_b', 'pay_seq_b');
    assert.equal(webhookB.status, 200);
    const verifyB = await sendVerify(slug, orderBId, 'rzp_ord_seq_b', 'pay_seq_b');
    assert.equal(verifyB.status, 200);

    const txB = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_seq_b' });
    assert.equal(txB.status, 'SUCCESS');
    await assertStock(tenantId, productId, 10, { available: 5, reserved: 0, sold: 5 });
  });

  it('5. payment.failed after SUCCESS changes nothing', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('fail-after-ok', 10);

    const orderRes = await placeOrder(slug, productId, 2);
    const orderId = orderRes.body.order.id;
    await createTxForOrder(tenantId, orderId, 1000, 'rzp_ord_late_fail');

    const verifyRes = await sendVerify(slug, orderId, 'rzp_ord_late_fail', 'pay_ok_1');
    assert.equal(verifyRes.status, 200);

    const lateFailRes = await sendWebhook('payment.failed', 'rzp_ord_late_fail', 'pay_fail_late');
    assert.equal(lateFailRes.status, 200);

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_late_fail' });
    assert.equal(tx.status, 'SUCCESS');

    const order = await Order.findById(orderId);
    assert.equal(order.status, 'PAID');

    await assertStock(tenantId, productId, 10, { available: 8, reserved: 0, sold: 2 });
  });

  it('6a. payment arrives after expiresAt before expiry job: MANUAL_RESOLUTION, then expiry job releases stock once', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('late-before-job', 10);

    const orderRes = await placeOrder(slug, productId, 2);
    const orderId = orderRes.body.order.id;
    await createTxForOrder(tenantId, orderId, 1000, 'rzp_ord_exp_a');
    await Order.findByIdAndUpdate(orderId, { expiresAt: new Date(Date.now() - 5000) });

    const verifyRes = await sendVerify(slug, orderId, 'rzp_ord_exp_a', 'pay_exp_a');
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.status, 'MANUAL_RESOLUTION');

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_exp_a' });
    assert.equal(tx.status, 'MANUAL_RESOLUTION');
    await assertStock(tenantId, productId, 10, { available: 8, reserved: 2, sold: 0 });

    await processExpiredReservations();
    const expiredOrder = await Order.findById(orderId);
    assert.equal(expiredOrder.status, 'EXPIRED');
    await assertStock(tenantId, productId, 10, { available: 10, reserved: 0, sold: 0 });
  });

  it('6b. expiry job runs first, then payment arrives: MANUAL_RESOLUTION and stock does not change', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('late-after-job', 10);

    const orderRes = await placeOrder(slug, productId, 3);
    const orderId = orderRes.body.order.id;
    await createTxForOrder(tenantId, orderId, 1500, 'rzp_ord_exp_b');
    await Order.findByIdAndUpdate(orderId, { expiresAt: new Date(Date.now() - 5000) });

    await processExpiredReservations();
    const expiredOrder = await Order.findById(orderId);
    assert.equal(expiredOrder.status, 'EXPIRED');
    await assertStock(tenantId, productId, 10, { available: 10, reserved: 0, sold: 0 });

    const webhookRes = await sendWebhook('payment.captured', 'rzp_ord_exp_b', 'pay_exp_b');
    assert.equal(webhookRes.status, 200);

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_exp_b' });
    assert.equal(tx.status, 'MANUAL_RESOLUTION');
    await assertStock(tenantId, productId, 10, { available: 10, reserved: 0, sold: 0 });
  });

  it('7. payment after cancellation becomes MANUAL_RESOLUTION and stock does not change', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('late-cancel', 10);

    const orderRes = await placeOrder(slug, productId, 4);
    const orderId = orderRes.body.order.id;
    const orderToken = orderRes.body.order.accessToken;
    await createTxForOrder(tenantId, orderId, 2000, 'rzp_ord_cancel');

    const cancelRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders/${orderId}/cancel`)
      .set('X-Order-Token', orderToken);
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.status, 'CANCELLED');

    const verifyRes = await sendVerify(slug, orderId, 'rzp_ord_cancel', 'pay_after_cancel');
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.status, 'MANUAL_RESOLUTION');

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_cancel' });
    assert.equal(tx.status, 'MANUAL_RESOLUTION');
    await assertStock(tenantId, productId, 10, { available: 10, reserved: 0, sold: 0 });
  });

  it('8. cancel and payment arrive together: order ends PAID or CANCELLED and stock matches', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('cancel-race', 10);

    const orderRes = await placeOrder(slug, productId, 4);
    const orderId = orderRes.body.order.id;
    const orderToken = orderRes.body.order.accessToken;
    await createTxForOrder(tenantId, orderId, 2000, 'rzp_ord_cancel_race');

    const [cancelRes, verifyRes] = await Promise.all([
      request(app)
        .post(`/api/v1/storefront/${slug}/orders/${orderId}/cancel`)
        .set('X-Order-Token', orderToken),
      sendVerify(slug, orderId, 'rzp_ord_cancel_race', 'pay_cancel_race'),
    ]);

    assert.notEqual(cancelRes.status, 500, `cancel returned 500: ${JSON.stringify(cancelRes.body)}`);
    assert.notEqual(verifyRes.status, 500, `verify returned 500: ${JSON.stringify(verifyRes.body)}`);

    const order = await Order.findById(orderId);
    assert.ok(order.status === 'PAID' || order.status === 'CANCELLED', `Unexpected status: ${order.status}`);

    const tx = await PaymentTransaction.findOne({ razorpayOrderId: 'rzp_ord_cancel_race' });
    if (order.status === 'PAID') {
      assert.equal(tx.status, 'SUCCESS');
      await assertStock(tenantId, productId, 10, { available: 6, reserved: 0, sold: 4 });
    } else {
      assert.equal(tx.status, 'MANUAL_RESOLUTION');
      await assertStock(tenantId, productId, 10, { available: 10, reserved: 0, sold: 0 });
    }
  });

  it('9. two buyers want the last unit: one succeeds, one gets 400 out-of-stock (not 500)', async () => {
    const { tenantId, productId, slug } = await setupStoreWithStock('last-unit', 1);

    const [res1, res2] = await Promise.all([
      placeOrder(slug, productId, 1, 'buyer1@example.com'),
      placeOrder(slug, productId, 1, 'buyer2@example.com'),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 400], `Expected [201, 400], got ${JSON.stringify(statuses)}`);

    const failedRes = res1.status === 400 ? res1 : res2;
    assert.match(failedRes.body.message, /Insufficient stock/i);

    await assertStock(tenantId, productId, 1, { available: 0, reserved: 1, sold: 0 });
  });

  it('10. stockService release or commit throws and rolls back transaction when reserved stock is too low', async () => {
    const stockService = require('../src/services/stockService');
    const { tenantId, productId } = await setupStoreWithStock('rollback-check', 5);

    const order = await Order.create({
      tenantId,
      customerName: 'Rollback Test',
      customerEmail: 'rb@example.com',
      customerPhone: '9999999999',
      deliveryAddress: '123 Test St',
      items: [{ productId, quantity: 3, sellingPrice: 500 }],
      totalAmount: 1500,
      status: 'PENDING_PAYMENT',
      expiresAt: new Date(Date.now() + 60000),
    });

    // Reserved is 0, but we try to release 3 and commit 3 inside transactions that also mutate order.status
    for (const action of ['release', 'commit']) {
      const session = await mongoose.startSession();
      await assert.rejects(async () => {
        await session.withTransaction(async () => {
          await Order.findByIdAndUpdate(order._id, { status: 'PAID' }, { session });
          await stockService[action](tenantId, [{ productId, quantity: 3 }], order._id, session);
        });
      });
      await session.endSession();

      // Verify transaction rolled back order status and stock stayed untouched
      const freshOrder = await Order.findById(order._id);
      assert.equal(freshOrder.status, 'PENDING_PAYMENT');
      await assertStock(tenantId, productId, 5, { available: 5, reserved: 0, sold: 0 });
    }
  });
});
