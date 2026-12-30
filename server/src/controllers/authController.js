const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const Tenant = require('../models/Tenant');
const User = require('../models/User');
const { ROLES } = require('../constants');
const normalizeEmail = require('../utils/normalizeEmail');

const RESERVED_SLUGS = new Set([
  'login',
  'register',
  'dashboard',
  'products',
  'suppliers',
  'inventory',
  'purchases',
  'inventory-movements',
  'orders',
  'analytics',
  'settings',
  'admin',
  'assets',
  'store',
  'storefront',
  'api',
]);

const SLUG_REGEX = /^[a-z0-9-]{3,40}$/;

const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '1d',
  });
};

const registerBusiness = async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    const { businessName, slug, name, email, password } = req.body;

    if (
      typeof businessName !== 'string' ||
      typeof slug !== 'string' ||
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !businessName.trim() ||
      !slug.trim() ||
      !name.trim() ||
      !email.trim() ||
      !password
    ) {
      res.status(400);
      throw new Error('Please provide all required fields as valid strings');
    }

    const trimmedSlug = slug.trim();
    if (!SLUG_REGEX.test(trimmedSlug) || RESERVED_SLUGS.has(trimmedSlug)) {
      res.status(400);
      throw new Error('Slug must be 3-40 lowercase letters, numbers, or hyphens and not a reserved word');
    }

    if (password.length < 8) {
      res.status(400);
      throw new Error('Password must be at least 8 characters');
    }

    let created = null;

    await session.withTransaction(async () => {
      const tenantExists = await Tenant.findOne({ slug: trimmedSlug }).session(session);
      if (tenantExists) {
        const err = new Error('Tenant slug already exists');
        err.statusCode = 400;
        throw err;
      }

      const normalizedEmail = normalizeEmail(email);
      const userExists = await User.findOne({ email: normalizedEmail })
        .collation({ locale: 'en', strength: 2 })
        .session(session);
      if (userExists) {
        const err = new Error('Email already registered');
        err.statusCode = 400;
        throw err;
      }

      const [tenant] = await Tenant.create(
        [{ name: businessName.trim(), slug: trimmedSlug }],
        { session }
      );

      const [user] = await User.create(
        [{
          name: name.trim(),
          email: normalizedEmail,
          password,
          role: ROLES.BUSINESS_ADMIN,
          tenantId: tenant._id,
        }],
        { session }
      );

      created = { tenant, user };
    });

    res.status(201).json({
      message: 'Business registered successfully',
      tenantId: created.tenant._id,
      user: {
        _id: created.user._id,
        name: created.user.name,
        email: created.user.email,
        role: created.user.role,
      },
    });
  } catch (error) {
    if (error.statusCode) {
      res.status(error.statusCode);
    }
    next(error);
  } finally {
    await session.endSession();
  }
};

const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !email.trim() ||
      !password
    ) {
      res.status(400);
      throw new Error('Please provide email and password');
    }

    const trimmedEmail = email.trim();
    const normalizedEmail = normalizeEmail(email);

    let user = await User.findOne({ email: trimmedEmail }).select('+password');
    if (!user && normalizedEmail !== trimmedEmail) {
      user = await User.findOne({ email: normalizedEmail }).select('+password');
    }
    if (!user) {
      res.status(401);
      throw new Error('Invalid email or password');
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      res.status(401);
      throw new Error('Invalid email or password');
    }

    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      tenantId: user.tenantId,
      token: generateToken(user._id),
    });
  } catch (error) {
    next(error);
  }
};

module.exports = { registerBusiness, login };
