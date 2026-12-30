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

async function setupBusiness(slug, customDefaultThreshold = null) {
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

  if (customDefaultThreshold !== null) {
    await Tenant.findByIdAndUpdate(tenantId, {
      businessWideDefaultLowStockThreshold: customDefaultThreshold,
    });
  }

  const supRes = await request(app)
    .post('/api/v1/business/suppliers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'Supplier' });
  assert.equal(supRes.status, 201);

  return { token, tenantId, supplierId: supRes.body.supplier.id };
}

describe('Low-stock threshold and inventory product fields tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('returns effectiveLowStockThreshold on products and final threshold + category/image/description on inventory (including 0)', async () => {
    const biz = await setupBusiness('thresh-a', 15);

    // 1. Product with own threshold
    const pOwn = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({
        name: 'Own Threshold',
        SKU: 'TH-OWN',
        sellingPrice: 100,
        category: 'Hardware',
        image: 'https://example.com/own.png',
        description: 'Custom threshold item',
        lowStockThreshold: 25,
      });
    assert.equal(pOwn.status, 201);
    assert.equal(pOwn.body.product.lowStockThreshold, 25);
    assert.equal(pOwn.body.product.effectiveLowStockThreshold, 25);

    // 2. Product without threshold -> inherits tenant default (15), keeps lowStockThreshold unset
    const pDefault = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({
        name: 'Default Threshold',
        SKU: 'TH-DEF',
        sellingPrice: 100,
        category: 'Tools',
      });
    assert.equal(pDefault.status, 201);
    assert.equal(pDefault.body.product.lowStockThreshold ?? null, null);
    assert.equal(pDefault.body.product.effectiveLowStockThreshold, 15);

    // 3. Product with threshold of 0 -> stays 0 (never falls back to 10 or 15)
    const pZero = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({
        name: 'Zero Threshold',
        SKU: 'TH-ZERO',
        sellingPrice: 100,
        lowStockThreshold: 0,
      });
    assert.equal(pZero.status, 201);
    assert.equal(pZero.body.product.lowStockThreshold, 0);
    assert.equal(pZero.body.product.effectiveLowStockThreshold, 0);

    // Receive stock for all 3 products
    const purRes = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${biz.token}`)
      .send({
        supplierId: biz.supplierId,
        items: [
          { productId: pOwn.body.product.id, quantity: 5, purchasePrice: 50 },
          { productId: pDefault.body.product.id, quantity: 5, purchasePrice: 50 },
          { productId: pZero.body.product.id, quantity: 5, purchasePrice: 50 },
        ],
      });
    assert.equal(purRes.status, 201);

    const recRes = await request(app)
      .post(`/api/v1/business/purchases/${purRes.body.purchase.id}/receive`)
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(recRes.status, 200);

    // Check GET /business/products
    const prodList = await request(app)
      .get('/api/v1/business/products')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(prodList.status, 200);
    const bySku = new Map(prodList.body.products.map((p) => [p.SKU, p]));
    assert.equal(bySku.get('TH-OWN').effectiveLowStockThreshold, 25);
    assert.equal(bySku.get('TH-DEF').lowStockThreshold ?? null, null);
    assert.equal(bySku.get('TH-DEF').effectiveLowStockThreshold, 15);
    assert.equal(bySku.get('TH-ZERO').effectiveLowStockThreshold, 0);

    // Check GET /business/inventory
    const invRes = await request(app)
      .get('/api/v1/business/inventory')
      .set('Authorization', `Bearer ${biz.token}`);
    assert.equal(invRes.status, 200);
    const invBySku = new Map(invRes.body.inventory.map((i) => [i.product.SKU, i.product]));

    assert.equal(invBySku.get('TH-OWN').lowStockThreshold, 25);
    assert.equal(invBySku.get('TH-OWN').category, 'Hardware');
    assert.equal(invBySku.get('TH-OWN').image, 'https://example.com/own.png');
    assert.equal(invBySku.get('TH-OWN').description, 'Custom threshold item');

    assert.equal(invBySku.get('TH-DEF').lowStockThreshold, 15);
    assert.equal(invBySku.get('TH-DEF').category, 'Tools');

    assert.equal(invBySku.get('TH-ZERO').lowStockThreshold, 0);
  });

  it('enforces tenant isolation for thresholds on products and inventory', async () => {
    const bizA = await setupBusiness('thresh-iso-a', 20);
    const bizB = await setupBusiness('thresh-iso-b', 7);

    const prodB = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${bizB.token}`)
      .send({ name: 'B Item', SKU: 'B-1', sellingPrice: 10 });
    assert.equal(prodB.status, 201);
    assert.equal(prodB.body.product.effectiveLowStockThreshold, 7);

    const purB = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${bizB.token}`)
      .send({
        supplierId: bizB.supplierId,
        items: [{ productId: prodB.body.product.id, quantity: 3, purchasePrice: 5 }],
      });
    await request(app)
      .post(`/api/v1/business/purchases/${purB.body.purchase.id}/receive`)
      .set('Authorization', `Bearer ${bizB.token}`);

    const invA = await request(app)
      .get('/api/v1/business/inventory')
      .set('Authorization', `Bearer ${bizA.token}`);
    assert.equal(invA.status, 200);
    assert.equal(invA.body.inventory.length, 0);
  });
});
