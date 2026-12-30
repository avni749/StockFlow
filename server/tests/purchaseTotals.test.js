const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

describe('Purchase totalCost calculation tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('returns rounded totalCost on create, list, details, and receive', async () => {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Total Biz',
        slug: 'total-biz',
        name: 'Admin',
        email: 'total@example.com',
        password: 'Password123!',
      });
    assert.equal(regRes.status, 201);

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'total@example.com', password: 'Password123!' });
    assert.equal(loginRes.status, 200);
    const { token } = loginRes.body;

    const supRes = await request(app)
      .post('/api/v1/business/suppliers')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Supplier 1' });
    assert.equal(supRes.status, 201);

    const p1Res = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Item 1', SKU: 'SKU-1', sellingPrice: 50 });
    assert.equal(p1Res.status, 201);

    const p2Res = await request(app)
      .post('/api/v1/business/products')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Item 2', SKU: 'SKU-2', sellingPrice: 80 });
    assert.equal(p2Res.status, 201);

    // 3 * 10.115 + 2 * 5.25 = 30.345 + 10.5 = 40.845 -> 40.85
    const createRes = await request(app)
      .post('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${token}`)
      .send({
        supplierId: supRes.body.supplier.id,
        items: [
          { productId: p1Res.body.product.id, quantity: 3, purchasePrice: 10.115 },
          { productId: p2Res.body.product.id, quantity: 2, purchasePrice: 5.25 },
        ],
      });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.purchase.totalCost, 40.85);

    const purchaseId = createRes.body.purchase.id;

    const listRes = await request(app)
      .get('/api/v1/business/purchases')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.purchases[0].totalCost, 40.85);

    const detailRes = await request(app)
      .get(`/api/v1/business/purchases/${purchaseId}`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.purchase.totalCost, 40.85);

    const receiveRes = await request(app)
      .post(`/api/v1/business/purchases/${purchaseId}/receive`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(receiveRes.status, 200);
    assert.equal(receiveRes.body.purchase.totalCost, 40.85);
  });
});
