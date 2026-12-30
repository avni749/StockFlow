const crypto = require('crypto');
const Tenant = require('../models/Tenant');
const PaymentTransaction = require('../models/PaymentTransaction');
const paymentService = require('../services/paymentService');
const secretService = require('../services/secretService');

const razorpayWebhook = async (req, res, next) => {
  try {
    const event = req.body.event;
    const paymentEntity = req.body.payload?.payment?.entity;

    if (!event || !paymentEntity) {
      return res.status(400).json({ message: 'Invalid webhook payload' });
    }

    if (event !== 'payment.captured' && event !== 'payment.failed') {
      return res.status(200).json({ message: 'Event ignored' });
    }

    const razorpayOrderId = paymentEntity.order_id;
    if (!razorpayOrderId) {
      return res.status(400).json({ message: 'Missing order_id in webhook' });
    }

    const tx = await PaymentTransaction.findOne({ razorpayOrderId });
    if (!tx) {
      return res.status(404).json({ message: 'Transaction not found' });
    }

    const tenant = await Tenant.findById(tx.tenantId);
    if (!tenant || !tenant.razorpayWebhookSecretEncrypted) {
      return res.status(400).json({ message: 'Tenant or webhook secret missing' });
    }

    const signature = req.headers['x-razorpay-signature'];
    if (!signature) {
      return res.status(400).json({ message: 'Missing signature' });
    }

    const webhookSecret = secretService.decryptSecret(tenant.razorpayWebhookSecretEncrypted);
    const expectedSignature = crypto.createHmac('sha256', webhookSecret)
      .update(req.rawBody || JSON.stringify(req.body))
      .digest('hex');

    if (!secretService.safeCompareHex(expectedSignature, signature)) {
      return res.status(400).json({ message: 'Invalid signature' });
    }

    if (event === 'payment.captured') {
      const result = await paymentService.applySuccessfulPayment({
        tenantId: tenant._id,
        razorpayOrderId,
        razorpayPaymentId: paymentEntity.id,
        eventType: 'WEBHOOK_PAYMENT_CAPTURED',
        lateEventType: 'WEBHOOK_LATE_OR_INVALID_CAPTURE',
        payload: req.body
      });

      if (result.notFound) {
        return res.status(404).json({ message: 'Transaction not found' });
      }

      if (result.alreadyProcessed) {
        return res.status(200).json({ message: 'Already processed' });
      }

      if (result.manualResolution) {
        return res.status(200).json({ message: 'Marked for manual resolution' });
      }

      return res.status(200).json({ ok: true });
    }

    await paymentService.recordPaymentFailure({
      tenantId: tenant._id,
      razorpayOrderId,
      payload: req.body
    });

    return res.status(200).json({ ok: true });
  } catch (error) {
    next(error);
  }
};

module.exports = { razorpayWebhook };
