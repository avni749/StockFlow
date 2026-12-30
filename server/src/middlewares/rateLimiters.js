const { rateLimit } = require('express-rate-limit');

const defaultSkip = () => process.env.NODE_ENV === 'test';

function createLoginLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    skip: defaultSkip,
    message: { message: 'Too many failed login attempts. Please try again later.' },
    ...overrides,
  });
}

function createRegisterLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    skip: defaultSkip,
    message: { message: 'Too many registration attempts. Please try again later.' },
    ...overrides,
  });
}

function createOrderLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: defaultSkip,
    message: { message: 'Too many order attempts. Please try again later.' },
    ...overrides,
  });
}

module.exports = {
  createLoginLimiter,
  createRegisterLimiter,
  createOrderLimiter,
  loginLimiter: createLoginLimiter(),
  registerLimiter: createRegisterLimiter(),
  orderLimiter: createOrderLimiter(),
};
