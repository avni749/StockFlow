const mongoose = require('mongoose');
const Order = require('../models/Order');
const PaymentTransaction = require('../models/PaymentTransaction');
const stockService = require('./stockService');

async function applySuccessfulPayment({
  tenantId,
  expectedOrderId,
  razorpayOrderId,
  razorpayPaymentId,
  eventType,
  lateEventType,
  payload,
}) {
  const session = await mongoose.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      const tx = await PaymentTransaction.findOne({ razorpayOrderId, tenantId }).session(session);
      if (!tx || (expectedOrderId && String(tx.orderId) !== String(expectedOrderId))) {
        result = { notFound: true };
        return;
      }

      if (tx.status === 'SUCCESS' || tx.status === 'MANUAL_RESOLUTION') {
        result = { alreadyProcessed: true, status: tx.status };
        return;
      }

      const paidOrder = await Order.findOneAndUpdate(
        {
          _id: tx.orderId,
          tenantId,
          status: 'PENDING_PAYMENT',
          expiresAt: { $gt: new Date() },
        },
        { status: 'PAID' },
        { session, returnDocument: 'after' }
      );

      if (!paidOrder) {
        tx.status = 'MANUAL_RESOLUTION';
        tx.razorpayPaymentId = razorpayPaymentId;
        tx.events.push({ eventType: lateEventType, payload });
        await tx.save({ session });

        result = { manualResolution: true, status: 'MANUAL_RESOLUTION' };
        return;
      }

      tx.status = 'SUCCESS';
      tx.razorpayPaymentId = razorpayPaymentId;
      tx.events.push({ eventType, payload });
      await tx.save({ session });

      await stockService.commit(tenantId, paidOrder.items, paidOrder._id, session);

      result = { paid: true, orderId: paidOrder._id, status: 'PAID' };
    });
  } finally {
    await session.endSession();
  }

  return result;
}

async function recordPaymentFailure({ tenantId, razorpayOrderId, payload }) {
  await PaymentTransaction.updateOne(
    { tenantId, razorpayOrderId, status: 'CREATED' },
    {
      $push: {
        events: {
          eventType: 'WEBHOOK_PAYMENT_FAILED',
          payload,
        },
      },
    }
  );
}

module.exports = {
  applySuccessfulPayment,
  recordPaymentFailure,
};
