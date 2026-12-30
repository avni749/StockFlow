const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const InventoryState = require('../src/models/InventoryState');
const InventoryMovement = require('../src/models/InventoryMovement');
const Tenant = require('../src/models/Tenant');
const secretService = require('../src/services/secretService');

async function registerAndLogin(businessName, slug, email, password = 'Password123!') {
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

  await Tenant.findByIdAndUpdate(loginRes.body.tenantId, {
    razorpayKeyId: 'rzp_test_core',
    razorpayKeySecretEncrypted: secretService.encryptSecret('core_test_secret'),
    razorpayWebhookSecretEncrypted: secretService.encryptSecret('core_webhook_secret'),
  });

  return {
    token: loginRes.body.token,
    tenantId: loginRes.body.tenantId,
    user: loginRes.body,
  };
}

async function createProductAndSupplier(token, suffix = '1') {
  const supplierRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Supplier ${suffix}` });
  assert.equal(supplierRes.status, 201);

  const productRes = await request(app)
    .post('/api/v1/business/products')
    .set('Authorization', `Bearer ${token}`)
    .send({
      name: `Widget ${suffix}`,
      SKU: `SKU-${suffix}`,
      sellingPrice: 500,
    });
  assert.equal(productRes.status, 201);

  return {
    supplierId: supplierRes.body.supplier.id,
    productId: productRes.body.product.id,
  };
}

async function createAndReceivePurchase(token, supplierId, productId, quantity) {
  const createRes = await request(app)
    .post('/api/v1/business/purchases')
    .set('Authorization', `Bearer ${token}`)
    .send({
      supplierId,
      items: [{ productId, quantity, purchasePrice: 250 }],
    });
  assert.equal(createRes.status, 201);

  const purchaseId = createRes.body.purchase.id;
  const receiveRes = await request(app)
    .post(`/api/v1/business/purchases/${purchaseId}/receive`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(receiveRes.status, 200);

  return purchaseId;
}

async function assertStockInvariant(tenantId, productId, expectedTotal, expected = {}) {
  const state = await InventoryState.findOne({ tenantId, productId });
  assert.ok(state, 'InventoryState should exist');
  assert.equal(
    state.available + state.reserved + state.sold,
    expectedTotal,
    `Expected available (${state.available}) + reserved (${state.reserved}) + sold (${state.sold}) === ${expectedTotal}`
  );
  if (expected.available !== undefined) assert.equal(state.available, expected.available);
  if (expected.reserved !== undefined) assert.equal(state.reserved, expected.reserved);
  if (expected.sold !== undefined) assert.equal(state.sold, expected.sold);
  return state;
}

describe('StockFlow core API tests (in-memory replica set)', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('logs in with valid credentials and rejects invalid password', async () => {
    const auth = await registerAndLogin('Alpha Store', 'alpha-store', 'alpha@example.com', 'Secret123!');
    assert.ok(auth.token);
    assert.ok(auth.tenantId);
    assert.equal(auth.user.role, 'BUSINESS_ADMIN');

    const badRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alpha@example.com', password: 'WrongPassword!' });
    assert.equal(badRes.status, 401);
  });

  it('enforces tenant isolation on products and purchases', async () => {
    const tenantA = await registerAndLogin('Tenant A', 'tenant-a', 'a@example.com');
    const tenantB = await registerAndLogin('Tenant B', 'tenant-b', 'b@example.com');

    const { supplierId, productId } = await createProductAndSupplier(tenantA.token, 'A1');

    const purchaseRes = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${tenantA.token}`)
      .send({
        supplierId,
        items: [{ productId, quantity: 10, purchasePrice: 100 }],
      });
    assert.equal(purchaseRes.status, 201);
    const purchaseId = purchaseRes.body.purchase.id;

    // Tenant B cannot read Tenant A's product
    const getOneRes = await request(app)
      .get(`/api/v1/business/products/${productId}`)
      .set('Authorization', `Bearer ${tenantB.token}`);
    assert.equal(getOneRes.status, 404);

    // Tenant B's product list excludes Tenant A's product
    const listRes = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${tenantB.token}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.products.length, 0);

    // Tenant B cannot receive Tenant A's purchase
    const receiveRes = await request(app)
      .post(`/api/v1/business/purchases/${purchaseId}/receive`)
      .set('Authorization', `Bearer ${tenantB.token}`);
    assert.equal(receiveRes.status, 404);
  });

  it('receives a purchase and updates stock, and rejects receiving twice', async () => {
    const auth = await registerAndLogin('Purchase Store', 'purchase-store', 'purchase@example.com');
    const { supplierId, productId } = await createProductAndSupplier(auth.token, 'P1');

    const purchaseId = await createAndReceivePurchase(auth.token, supplierId, productId, 20);
    await assertStockInvariant(auth.tenantId, productId, 20, {
      available: 20,
      reserved: 0,
      sold: 0,
    });

    const movements = await InventoryMovement.find({
      tenantId: auth.tenantId,
      productId,
      type: 'PURCHASE_RECEIVED',
      reference: purchaseId,
    });
    assert.equal(movements.length, 1);
    assert.equal(movements[0].quantity, 20);

    // Receiving the same purchase twice returns 400 and does not add stock again
    const secondReceive = await request(app)
      .post(`/api/v1/business/purchases/${purchaseId}/receive`)
      .set('Authorization', `Bearer ${auth.token}`);
    assert.equal(secondReceive.status, 400);

    await assertStockInvariant(auth.tenantId, productId, 20, {
      available: 20,
      reserved: 0,
      sold: 0,
    });
  });

  it('creates an order, rejects ordering more than available, and cancels idempotently', async () => {
    const slug = 'order-store';
    const auth = await registerAndLogin('Order Store', slug, 'order@example.com');
    const { supplierId, productId } = await createProductAndSupplier(auth.token, 'O1');
    await createAndReceivePurchase(auth.token, supplierId, productId, 10);

    // Ordering more than available stock returns 400 and changes nothing
    const overOrderRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({
        customerName: 'Alice',
        customerEmail: 'alice@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 Main St',
        items: [{ productId, quantity: 11 }],
      });
    assert.equal(overOrderRes.status, 400);
    await assertStockInvariant(auth.tenantId, productId, 10, {
      available: 10,
      reserved: 0,
      sold: 0,
    });

    // Valid order reserves stock
    const orderRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders`)
      .send({
        customerName: 'Alice',
        customerEmail: 'alice@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 Main St',
        items: [{ productId, quantity: 4 }],
      });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.order.status, 'PENDING_PAYMENT');
    const orderId = orderRes.body.order.id;
    const orderToken = orderRes.body.order.accessToken;

    await assertStockInvariant(auth.tenantId, productId, 10, {
      available: 6,
      reserved: 4,
      sold: 0,
    });

    // Cancel order releases reserved stock
    const cancelRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders/${orderId}/cancel`)
      .set('X-Order-Token', orderToken);
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.status, 'CANCELLED');

    await assertStockInvariant(auth.tenantId, productId, 10, {
      available: 10,
      reserved: 0,
      sold: 0,
    });

    // Cancelling the same order twice does not release stock twice
    const secondCancelRes = await request(app)
      .post(`/api/v1/storefront/${slug}/orders/${orderId}/cancel`)
      .set('X-Order-Token', orderToken);
    assert.equal(secondCancelRes.status, 200);

    await assertStockInvariant(auth.tenantId, productId, 10, {
      available: 10,
      reserved: 0,
      sold: 0,
    });
  });
});
