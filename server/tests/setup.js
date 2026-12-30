const crypto = require('crypto');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const TEST_PAYMENT_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

// Ensure test mode and never read real MONGO_URI
process.env.NODE_ENV = 'test';
delete process.env.MONGO_URI;
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-jwt-secret';
}
process.env.PAYMENT_SECRETS_KEY = TEST_PAYMENT_SECRETS_KEY;

// Import only src/app.js (never index.js, src/config/db.js, or src/seed/superAdmin.js)
const app = require('../src/app');

let replSet = null;
let expectedPort = null;

function assertInMemoryConnection() {
  if (!replSet || expectedPort === null) {
    throw new Error('Safety check failed: in-memory replica set is not initialized');
  }
  const { host, port, readyState } = mongoose.connection;
  if (readyState !== 1) {
    throw new Error(`Safety check failed: mongoose is not connected (readyState=${readyState})`);
  }
  if (host !== '127.0.0.1' || port !== expectedPort) {
    throw new Error(
      `Safety check failed: expected 127.0.0.1:${expectedPort}, got ${host}:${port}`
    );
  }
}

async function setupTestDB() {
  delete process.env.MONGO_URI;

  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
  });

  const uri = replSet.getUri();
  expectedPort = Number(new URL(uri).port);

  await mongoose.connect(uri);
  assertInMemoryConnection();

  // Wait for indexes on every registered model before running any transaction
  await Promise.all(
    Object.values(mongoose.models).map((model) => model.init())
  );
}

async function clearDatabase() {
  assertInMemoryConnection();

  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
}

async function teardownTestDB() {
  await mongoose.disconnect();
  if (replSet) {
    await replSet.stop();
    replSet = null;
    expectedPort = null;
  }
}

module.exports = {
  app,
  setupTestDB,
  clearDatabase,
  teardownTestDB,
  assertInMemoryConnection,
  TEST_PAYMENT_SECRETS_KEY,
};
