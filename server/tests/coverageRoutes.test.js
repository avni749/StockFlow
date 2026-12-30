const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const User = require('../src/models/User');
const Tenant = require('../src/models/Tenant');
const Alert = require('../src/models/Alert');
const secretService = require('../src/services/secretService');
const emailService = require('../src/services/emailService');
const { processLowStockAlerts } = require('../src/services/schedulerService');

async function registerAdmin(slug, name = 'Admin') {
  const regRes = await request(app)
    .post('/api/v1/auth/register')
    .send({
      businessName: `Biz ${slug}`,
      slug,
      name,
      email: `${slug}@example.com`,
      password: 'Password123!',
    });
  assert.equal(regRes.status, 201);

  const loginRes = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: `${slug}@example.com`, password: 'Password123!' });
  assert.equal(loginRes.status, 200);

  return {
    token: loginRes.body.token,
    tenantId: loginRes.body.tenantId,
    slug,
  };
}

describe('Coverage for admin, staff, catalog, purchases, inventory, insights, and alerts', () => {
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

  it('super admin lists, suspends, and reactivates businesses; suspended business is blocked; other roles get 403', async () => {
    const biz = await registerAdmin('sa-biz');
    const superAdmin = await User.create({
      name: 'Super Admin',
      email: 'super@example.com',
      password: 'Password123!',
      role: 'SUPER_ADMIN',
      tenantId: null,
    });
    const superToken = jwt.sign({ id: superAdmin._id }, process.env.JWT_SECRET, { expiresIn: '1h' });

    // Non-super-admin gets 403
    const nonAdminRes = await request(app)
      .get('/api/v1/admin/businesses')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(nonAdminRes.status, 403);

    // List businesses
    const listRes = await request(app)
      .get('/api/v1/admin/businesses')
      .set('Authorization', `Bearer ${superToken}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.businesses.length, 1);
    assert.equal(listRes.body.businesses[0].status, 'ACTIVE');

    // Suspend business
    const suspRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.tenantId}/suspend`)
      .set('Authorization', `Bearer ${superToken}`);
    assert.equal(suspRes.status, 200);
    assert.equal(suspRes.body.business.status, 'SUSPENDED');

    // Suspended business cannot use protected routes or show storefront
    const blockedProtected = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(blockedProtected.status, 403);

    const blockedStorefront = await request(app).get(`/api/v1/storefront/${biz.slug}`);
    assert.equal(blockedStorefront.status, 404);

    // Reactivate business
    const reactRes = await request(app)
      .patch(`/api/v1/admin/businesses/${biz.tenantId}/reactivate`)
      .set('Authorization', `Bearer ${superToken}`);
    assert.equal(reactRes.status, 200);
    assert.equal(reactRes.body.business.status, 'ACTIVE');

    const okProtected = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(okProtected.status, 200);
  });

  it('staff CRUD, suspend/reactivate, suspended staff blocked, and staff cannot manage staff', async () => {
    const biz = await registerAdmin('staff-crud');

    const createRes = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ name: 'Staff One', email: 's1@example.com', password: 'Password123!' });
    assert.equal(createRes.status, 201);
    const staffId = createRes.body.staff.id;

    const listRes = await request(app)
      .get('/api/v1/business/staff')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.staff.length, 1);

    const getRes = await request(app)
      .get(`/api/v1/business/staff/${staffId}`)
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.staff.name, 'Staff One');

    const editRes = await request(app)
      .patch(`/api/v1/business/staff/${staffId}`)
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ name: 'Staff Updated' });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.staff.name, 'Staff Updated');

    const staffLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 's1@example.com', password: 'Password123!' });
    assert.equal(staffLogin.status, 200);
    const staffToken = staffLogin.body.token;

    // Staff cannot manage staff
    const staffBlocked = await request(app)
      .get('/api/v1/business/staff')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffBlocked.status, 403);

    // Suspend staff -> blocked from protected routes
    const suspRes = await request(app)
      .patch(`/api/v1/business/staff/${staffId}/suspend`)
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(suspRes.status, 200);
    assert.equal(suspRes.body.staff.status, 'SUSPENDED');

    const staffBlockedAfterSuspend = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffBlockedAfterSuspend.status, 403);

    // Reactivate staff -> allowed again
    const reactRes = await request(app)
      .patch(`/api/v1/business/staff/${staffId}/reactivate`)
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(reactRes.status, 200);
    assert.equal(reactRes.body.staff.status, 'ACTIVE');

    const staffOkAfterReact = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffOkAfterReact.status, 200);
  });

  it('products, suppliers, purchases, storefront catalog, and tenant isolation', async () => {
    const bizA = await registerAdmin('cat-a');
    const bizB = await registerAdmin('cat-b');

    // Supplier create, list, get, edit, deactivate + isolation
    const supCreate = await request(app)
      .post('/api/v1/business/suppliers')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ name: 'Sup A' });
    assert.equal(supCreate.status, 201);
    const supId = supCreate.body.supplier.id;

    const supList = await request(app)
      .get('/api/v1/business/suppliers')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(supList.status, 200);
    assert.equal(supList.body.suppliers.length, 1);

    const supGet = await request(app)
      .get(`/api/v1/business/suppliers/${supId}`)
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(supGet.status, 200);

    const supPatch = await request(app)
      .patch(`/api/v1/business/suppliers/${supId}`)
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ name: 'Sup A2' });
    assert.equal(supPatch.status, 200);
    assert.equal(supPatch.body.supplier.name, 'Sup A2');

    // Biz B cannot see Biz A's supplier
    const supIso = await request(app)
      .get(`/api/v1/business/suppliers/${supId}`)
      .set('Authorization', `Bearer ${bizB.token}`);
    assert.equal(supIso.status, 404);

    // Product create, edit, deactivate + isolation
    const prodCreate = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ name: 'Prod A', SKU: 'PA-1', sellingPrice: 120 });
    assert.equal(prodCreate.status, 201);
    const prodId = prodCreate.body.product.id;

    const prodPatch = await request(app)
      .patch(`/api/v1/business/products/${prodId}`)
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ sellingPrice: 150 });
    assert.equal(prodPatch.status, 200);
    assert.equal(prodPatch.body.product.sellingPrice, 150);

    // Storefront catalog & single product
    const sfList = await request(app).get(`/api/v1/storefront/${bizA.slug}/products`);
    assert.equal(sfList.status, 200);
    assert.equal(sfList.body.products.length, 1);

    const sfOne = await request(app).get(`/api/v1/storefront/${bizA.slug}/products/${prodId}`);
    assert.equal(sfOne.status, 200);
    assert.equal(sfOne.body.product.name, 'Prod A');

    // Purchase create, edit while pending, receive, refuse edit after receiving
    const purCreate = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ supplierId: supId, items: [{ productId: prodId, quantity: 5, purchasePrice: 60 }] });
    assert.equal(purCreate.status, 201);
    const purId = purCreate.body.purchase.id;

    const purEdit = await request(app)
      .patch(`/api/v1/business/purchases/${purId}`)
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ items: [{ productId: prodId, quantity: 8, purchasePrice: 60 }] });
    assert.equal(purEdit.status, 200);
    assert.equal(purEdit.body.purchase.items[0].quantity, 8);

    const purReceive = await request(app)
      .post(`/api/v1/business/purchases/${purId}/receive`)
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(purReceive.status, 200);

    const purEditAfter = await request(app)
      .patch(`/api/v1/business/purchases/${purId}`)
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ items: [{ productId: prodId, quantity: 10, purchasePrice: 60 }] });
    assert.equal(purEditAfter.status, 400);

    // Deactivate product & supplier
    const prodDeact = await request(app)
      .patch(`/api/v1/business/products/${prodId}/deactivate`)
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(prodDeact.status, 200);
    assert.equal(prodDeact.body.product.status, 'INACTIVE');

    const supDeact = await request(app)
      .patch(`/api/v1/business/suppliers/${supId}/deactivate`)
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(supDeact.status, 200);
    assert.equal(supDeact.body.supplier.status, 'INACTIVE');
  });

  it('inventory, stock movements, and dashboard insights (only PAID counts as revenue) with tenant isolation', async () => {
    const bizA = await registerAdmin('ins-a');
    const bizB = await registerAdmin('ins-b');

    await Tenant.findByIdAndUpdate(bizA.tenantId, {
      razorpayKeyId: 'rzp_test_ins',
      razorpayKeySecretEncrypted: secretService.encryptSecret('ins_sec'),
      razorpayWebhookSecretEncrypted: secretService.encryptSecret('ins_wh'),
    });

    const supRes = await request(app)
      .post('/api/v1/business/suppliers')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ name: 'Sup' });
    const prodRes = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ name: 'Gadget', SKU: 'GAD-1', sellingPrice: 200, lowStockThreshold: 5 });
    const productId = prodRes.body.product.id;

    const purRes = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${bizA.token}`)
      .send({ supplierId: supRes.body.supplier.id, items: [{ productId, quantity: 10, purchasePrice: 80 }] });
    await request(app)
      .post(`/api/v1/business/purchases/${purRes.body.purchase.id}/receive`)
      .set('Authorization', `Bearer ${bizA.token}`);

    // Order 1: PENDING_PAYMENT (2 units) - should NOT count as revenue
    await request(app)
      .post(`/api/v1/storefront/${bizA.slug}/orders`)
      .send({
        customerName: 'Pending',
        customerEmail: 'p@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 2 }],
      });

    // Order 2: PAID (3 units = 600)
    const o2Res = await request(app)
      .post(`/api/v1/storefront/${bizA.slug}/orders`)
      .send({
        customerName: 'Paid',
        customerEmail: 'paid@example.com',
        customerPhone: '9999999999',
        deliveryAddress: '123 St',
        items: [{ productId, quantity: 3 }],
      });
    const Order = require('../src/models/Order');
    const InventoryState = require('../src/models/InventoryState');
    await Order.findByIdAndUpdate(o2Res.body.order.id, { status: 'PAID' });
    await InventoryState.findOneAndUpdate(
      { tenantId: bizA.tenantId, productId },
      { available: 5, reserved: 2, sold: 3 }
    );

    // Inventory endpoint
    const invRes = await request(app)
      .get('/api/v1/business/inventory')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(invRes.status, 200);
    assert.equal(invRes.body.inventory.length, 1);
    assert.equal(invRes.body.inventory[0].available, 5);
    assert.equal(invRes.body.inventory[0].reserved, 2);
    assert.equal(invRes.body.inventory[0].sold, 3);
    assert.equal(invRes.body.inventory[0].total, 10);

    // Inventory movements list & single + isolation
    const movList = await request(app)
      .get('/api/v1/business/inventory-movements')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(movList.status, 200);
    assert.ok(movList.body.inventoryMovements.length >= 2);
    const movId = movList.body.inventoryMovements[0].id;

    const movOne = await request(app)
      .get(`/api/v1/business/inventory-movements/${movId}`)
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(movOne.status, 200);

    const movIso = await request(app)
      .get(`/api/v1/business/inventory-movements/${movId}`)
      .set('Authorization', `Bearer ${bizB.token}`);
    assert.equal(movIso.status, 404);

    // Insights: stock-overview, sales, top-selling
    const stockOv = await request(app)
      .get('/api/v1/business/insights/stock-overview')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(stockOv.status, 200);
    assert.equal(stockOv.body.totalAvailable, 5);
    assert.equal(stockOv.body.totalReserved, 2);
    assert.equal(stockOv.body.totalSold, 3);
    assert.equal(stockOv.body.totalStock, 10);

    const salesRes = await request(app)
      .get('/api/v1/business/insights/sales')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(salesRes.status, 200);
    assert.equal(salesRes.body.totalOrders, 2);
    assert.equal(salesRes.body.paidOrders, 1);
    assert.equal(salesRes.body.pendingOrders, 1);
    assert.equal(salesRes.body.grossRevenue, 600);

    const topRes = await request(app)
      .get('/api/v1/business/insights/top-selling')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(topRes.status, 200);
    assert.equal(topRes.body.length, 1);
    assert.equal(topRes.body[0].quantitySold, 3);
    assert.equal(topRes.body[0].revenue, 600);
  });

  it('low-stock alerts: creates one alert, sends one fake email, no repeat alert, and resolves after restock', async () => {
    const biz = await registerAdmin('alert-biz');
    let emailCalls = 0;
    mock.method(emailService, 'sendLowStockEmail', async () => {
      emailCalls += 1;
    });

    const supRes = await request(app)
      .post('/api/v1/business/suppliers')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ name: 'Sup' });
    const prodRes = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ name: 'Bolt', SKU: 'BOLT-1', sellingPrice: 10, lowStockThreshold: 10 });
    const productId = prodRes.body.product.id;

    // Receive 4 units (< threshold 10)
    const p1 = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ supplierId: supRes.body.supplier.id, items: [{ productId, quantity: 4, purchasePrice: 5 }] });
    await request(app)
      .post(`/api/v1/business/purchases/${p1.body.purchase.id}/receive`)
      .set('Authorization', `Bearer ${biz.token}`);

    await processLowStockAlerts();
    assert.equal(emailCalls, 1);
    let alerts = await Alert.find({ tenantId: biz.tenantId, productId });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].status, 'ACTIVE');

    // Run again: no repeat alert or email
    await processLowStockAlerts();
    assert.equal(emailCalls, 1);
    alerts = await Alert.find({ tenantId: biz.tenantId, productId });
    assert.equal(alerts.length, 1);

    // Restock 10 more units (available = 14 >= 10)
    const p2 = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({ supplierId: supRes.body.supplier.id, items: [{ productId, quantity: 10, purchasePrice: 5 }] });
    await request(app)
      .post(`/api/v1/business/purchases/${p2.body.purchase.id}/receive`)
      .set('Authorization', `Bearer ${biz.token}`);

    await processLowStockAlerts();
    alerts = await Alert.find({ tenantId: biz.tenantId, productId });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].status, 'RESOLVED');
    assert.ok(alerts[0].resolvedAt);
  });
});
