const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
} = require('./setup');

const User = require('../src/models/User');

describe('Email normalization and case-insensitive uniqueness tests', () => {
  before(async () => {
    await setupTestDB();
  });

  beforeEach(async () => {
    await clearDatabase();
  });

  after(async () => {
    await teardownTestDB();
  });

  it('normalizes staff email on create/update so staff created with " Staff@X.com " can log in as staff@x.com', async () => {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Email Biz',
        slug: 'email-biz',
        name: 'Admin',
        email: 'Admin@Example.com',
        password: 'Password123!',
      });
    assert.equal(regRes.status, 201);

    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'admin@example.com', password: 'Password123!' });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    // Create staff with spaces and capital letters
    const staffCreate = await request(app)
      .post('/api/v1/business/staff')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Staff', email: ' Staff@X.com ', password: 'Password123!' });
    assert.equal(staffCreate.status, 201);
    assert.equal(staffCreate.body.staff.email, 'staff@x.com');

    // Staff logs in with lowercase email
    const staffLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'staff@x.com', password: 'Password123!' });
    assert.equal(staffLogin.status, 200);

    // Updating staff's own name without changing email works
    const selfUpdate = await request(app)
      .patch(`/api/v1/business/staff/${staffCreate.body.staff.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Staff Renamed', email: 'STAFF@X.COM' });
    assert.equal(selfUpdate.status, 200);
    assert.equal(selfUpdate.body.staff.email, 'staff@x.com');

    // Updating staff to admin's email (different case) fails with 400
    const dupUpdate = await request(app)
      .patch(`/api/v1/business/staff/${staffCreate.body.staff.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'ADMIN@EXAMPLE.COM' });
    assert.equal(dupUpdate.status, 400);
  });

  it('prevents A@x.com and a@x.com from both registering', async () => {
    const r1 = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Biz One',
        slug: 'biz-one-em',
        name: 'Admin 1',
        email: 'A@x.com',
        password: 'Password123!',
      });
    assert.equal(r1.status, 201);

    const r2 = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Biz Two',
        slug: 'biz-two-em',
        name: 'Admin 2',
        email: 'a@x.com',
        password: 'Password123!',
      });
    assert.equal(r2.status, 400);
  });

  it('allows an existing legacy user saved as Old@X.com to log in by typing Old@X.com', async () => {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        businessName: 'Legacy Biz',
        slug: 'legacy-em',
        name: 'Admin',
        email: 'legadmin@example.com',
        password: 'Password123!',
      });
    assert.equal(regRes.status, 201);

    // Simulate legacy account saved with mixed-case email directly in DB
    const legacy = new User({
      name: 'Legacy User',
      email: 'temp@x.com',
      password: 'Password123!',
      role: 'STAFF',
      tenantId: regRes.body.tenantId,
    });
    await legacy.save();
    await User.collection.updateOne({ _id: legacy._id }, { $set: { email: 'Old@X.com' } });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'Old@X.com', password: 'Password123!' });
    assert.equal(loginRes.status, 200);
  });
});
