const Order = require('../models/Order');
const PaymentTransaction = require('../models/PaymentTransaction');

const ALLOWED_STATUSES = ['PENDING_PAYMENT', 'PAID', 'CANCELLED', 'EXPIRED'];

const getOrders = async (req, res, next) => {
  try {
    const { status, paymentNeedsReview, page = 1, limit = 20 } = req.query;

    const query = { tenantId: req.user.tenantId };

    if (status) {
      if (!ALLOWED_STATUSES.includes(status)) {
        res.status(400);
        throw new Error('Invalid status filter provided');
      }
      query.status = status;
    }

    if (paymentNeedsReview === 'true') {
      const reviewOrderIds = await PaymentTransaction.distinct('orderId', {
        tenantId: req.user.tenantId,
        status: 'MANUAL_RESOLUTION'
      });
      query._id = { $in: reviewOrderIds };
    }

    const pageNum = parseInt(page, 10) > 0 ? parseInt(page, 10) : 1;
    const limitNum = parseInt(limit, 10) > 0 ? parseInt(limit, 10) : 20;
    const skip = (pageNum - 1) * limitNum;

    const total = await Order.countDocuments(query);
    const orders = await Order.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .populate('items.productId', 'name SKU');

    const orderIds = orders.map((o) => o._id);
    const reviewIds = orderIds.length > 0
      ? await PaymentTransaction.distinct('orderId', {
          tenantId: req.user.tenantId,
          orderId: { $in: orderIds },
          status: 'MANUAL_RESOLUTION'
        })
      : [];
    const reviewSet = new Set(reviewIds.map((id) => String(id)));

    const ordersWithReview = orders.map((o) => ({
      ...o.toObject(),
      paymentNeedsReview: reviewSet.has(String(o._id))
    }));

    res.json({
      orders: ordersWithReview,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum)
      }
    });
  } catch (error) {
    next(error);
  }
};

const getOrder = async (req, res, next) => {
  try {
    const order = await Order.findOne({
      _id: req.params.orderId,
      tenantId: req.user.tenantId
    }).populate('items.productId', 'name SKU');

    if (!order) {
      res.status(404);
      throw new Error('Order not found');
    }

    const manualTx = await PaymentTransaction.findOne({
      orderId: order._id,
      tenantId: req.user.tenantId,
      status: 'MANUAL_RESOLUTION'
    });

    const paymentTx = manualTx || await PaymentTransaction.findOne({
      orderId: order._id,
      tenantId: req.user.tenantId
    }).sort({ createdAt: -1 });

    let paymentSummary = null;
    if (paymentTx) {
      paymentSummary = {
        status: paymentTx.status,
        razorpayOrderId: paymentTx.razorpayOrderId,
        razorpayPaymentId: paymentTx.razorpayPaymentId || null,
        amount: paymentTx.amount,
        currency: paymentTx.currency
      };
    }

    const responsePayload = {
      _id: order._id,
      tenantId: order.tenantId,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      customerPhone: order.customerPhone,
      deliveryAddress: order.deliveryAddress,
      items: order.items,
      totalAmount: order.totalAmount,
      status: order.status,
      orderSource: order.orderSource,
      expiresAt: order.expiresAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      paymentNeedsReview: Boolean(manualTx),
      payment: paymentSummary
    };

    res.json(responsePayload);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getOrders,
  getOrder
};
