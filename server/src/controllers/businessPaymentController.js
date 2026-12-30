const Tenant = require('../models/Tenant');
const Order = require('../models/Order');
const PaymentTransaction = require('../models/PaymentTransaction');
const secretService = require('../services/secretService');
const razorpayClient = require('../services/razorpayClient');

function buildWebhookUrl(req) {
  const base = process.env.PUBLIC_API_URL
    ? process.env.PUBLIC_API_URL.replace(/\/+$/, '')
    : `${req.protocol}://${req.get('host')}`;
  return `${base}/api/v1/webhooks/razorpay`;
}

function formatSettingsResponse(tenant, req) {
  return {
    keyId: tenant.razorpayKeyId || null,
    keySecretSet: Boolean(tenant.razorpayKeySecretEncrypted),
    webhookSecretSet: Boolean(tenant.razorpayWebhookSecretEncrypted),
    webhookUrl: buildWebhookUrl(req),
  };
}

const getRazorpaySettings = async (req, res, next) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      res.status(404);
      throw new Error('Tenant not found');
    }
    res.json(formatSettingsResponse(tenant, req));
  } catch (error) {
    next(error);
  }
};

const updateRazorpaySettings = async (req, res, next) => {
  try {
    const { keyId, keySecret, webhookSecret } = req.body;

    if (
      typeof keyId !== 'string' ||
      typeof keySecret !== 'string' ||
      typeof webhookSecret !== 'string' ||
      !keyId.trim() ||
      !keySecret.trim() ||
      !webhookSecret.trim()
    ) {
      res.status(400);
      throw new Error('keyId, keySecret, and webhookSecret are required');
    }

    const trimmedKeyId = keyId.trim();
    const trimmedKeySecret = keySecret.trim();
    const trimmedWebhookSecret = webhookSecret.trim();

    if (!trimmedKeyId.startsWith('rzp_test_')) {
      res.status(400);
      throw new Error('Only Razorpay test keys (starting with rzp_test_) are allowed');
    }

    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      res.status(404);
      throw new Error('Tenant not found');
    }

    const activeOrders = await Order.find({
      tenantId: req.user.tenantId,
      status: 'PENDING_PAYMENT',
      expiresAt: { $gt: new Date() },
    }).select('_id');

    if (activeOrders.length > 0) {
      const activeOrderIds = activeOrders.map((o) => o._id);
      const pendingTx = await PaymentTransaction.findOne({
        tenantId: req.user.tenantId,
        orderId: { $in: activeOrderIds },
        status: 'CREATED',
      });
      if (pendingTx) {
        res.status(409);
        throw new Error('Cannot change Razorpay keys while an active payment is in progress');
      }
    }

    const encryptedKeySecret = secretService.encryptSecret(trimmedKeySecret);
    const encryptedWebhookSecret = secretService.encryptSecret(trimmedWebhookSecret);

    tenant.razorpayKeyId = trimmedKeyId;
    tenant.razorpayKeySecretEncrypted = encryptedKeySecret;
    tenant.razorpayWebhookSecretEncrypted = encryptedWebhookSecret;
    await tenant.save();

    res.json(formatSettingsResponse(tenant, req));
  } catch (error) {
    next(error);
  }
};

const testRazorpayConnection = async (req, res, next) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      res.status(404);
      throw new Error('Tenant not found');
    }

    if (!tenant.razorpayKeyId || !tenant.razorpayKeySecretEncrypted) {
      res.status(400);
      throw new Error('Razorpay credentials are not configured');
    }

    const keySecret = secretService.decryptSecret(tenant.razorpayKeySecretEncrypted);
    const rzp = razorpayClient.createClient(tenant.razorpayKeyId, keySecret);

    try {
      await rzp.orders.all({ count: 1 });
    } catch {
      return res.status(400).json({ message: 'Razorpay test connection failed' });
    }

    res.json({ ok: true, message: 'Razorpay test connection succeeded' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getRazorpaySettings,
  updateRazorpaySettings,
  testRazorpayConnection,
};
