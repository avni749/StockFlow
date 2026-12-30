const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const Product = require('../models/Product');
const Order = require('../models/Order');
const stockService = require('../services/stockService');
const paymentService = require('../services/paymentService');
const secretService = require('../services/secretService');
const razorpayClient = require('../services/razorpayClient');

const getStorefront = async (req, res, next) => {
  try {
    const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' });
    if (!tenant) {
      res.status(404);
      throw new Error('Storefront not found');
    }
    res.json({
      storefront: {
        id: tenant._id,
        name: tenant.name,
        slug: tenant.slug,
        paymentsEnabled: secretService.isPaymentsConfigured(tenant)
      }
    });
  } catch (error) {
    next(error);
  }
};

const getProducts = async (req, res, next) => {
  try {
    const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' });
    if (!tenant) {
      res.status(404);
      throw new Error('Storefront not found');
    }
    const products = await Product.find({ tenantId: tenant._id, status: 'ACTIVE' });
    res.json({
      products: products.map(p => ({
        id: p._id, name: p.name, SKU: p.SKU, description: p.description, sellingPrice: p.sellingPrice, category: p.category, image: p.image
      }))
    });
  } catch (error) {
    next(error);
  }
};

const getProduct = async (req, res, next) => {
  try {
    const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' });
    if (!tenant) {
      res.status(404);
      throw new Error('Storefront not found');
    }
    const product = await Product.findOne({ _id: req.params.productId, tenantId: tenant._id, status: 'ACTIVE' });
    if (!product) {
      res.status(404);
      throw new Error('Product not found');
    }
    res.json({
      product: {
        id: product._id, name: product.name, SKU: product.SKU, description: product.description, sellingPrice: product.sellingPrice, category: product.category, image: product.image
      }
    });
  } catch (error) {
    next(error);
  }
};

const createOrder = async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    const { customerName, customerEmail, customerPhone, deliveryAddress, items } = req.body;

    if (!customerName || !customerEmail || !customerPhone || !deliveryAddress) {
      res.status(400);
      throw new Error('Missing required customer details');
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      res.status(400);
      throw new Error('Order must contain items');
    }

    // Merge duplicate productIds to prevent InventoryState read/overwrite race conditions
    const mergedItemsMap = new Map();
    for (const item of items) {
      if (!item.productId || !item.quantity || item.quantity <= 0) {
        res.status(400);
        throw new Error('Invalid item data');
      }
      mergedItemsMap.set(
        item.productId,
        (mergedItemsMap.get(item.productId) || 0) + item.quantity
      );
    }
    const uniqueItems = Array.from(mergedItemsMap.entries()).map(([productId, quantity]) => ({ productId, quantity }));

    let createdOrder = null;

    await session.withTransaction(async () => {
      const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' }).session(session);
      if (!tenant) {
        const err = new Error('Storefront not found');
        err.statusCode = 404;
        throw err;
      }

      if (!secretService.isPaymentsConfigured(tenant)) {
        const err = new Error('Payments are not configured for this store');
        err.statusCode = 400;
        throw err;
      }

      let totalAmount = 0;
      const orderItems = [];
      const reserveItems = [];

      for (const item of uniqueItems) {
        const product = await Product.findOne({ _id: item.productId, tenantId: tenant._id, status: 'ACTIVE' }).session(session);
        if (!product) {
          const err = new Error(`Product ${item.productId} not found or inactive`);
          err.statusCode = 404;
          throw err;
        }

        orderItems.push({
          productId: product._id,
          quantity: item.quantity,
          sellingPrice: product.sellingPrice
        });

        reserveItems.push({
          productId: product._id,
          quantity: item.quantity,
          productName: product.name
        });

        totalAmount += (product.sellingPrice * item.quantity);
      }

      const orderId = new mongoose.Types.ObjectId();
      await stockService.reserve(tenant._id, reserveItems, orderId, session);

      // Determine expiry
      const duration = tenant.reservationDurationMinutes || 15;
      const expiresAt = new Date(Date.now() + duration * 60000);

      const order = await Order.create([{
        _id: orderId,
        tenantId: tenant._id,
        customerName,
        customerEmail,
        customerPhone,
        deliveryAddress,
        items: orderItems,
        totalAmount,
        status: 'PENDING_PAYMENT',
        orderSource: 'STOREFRONT',
        expiresAt
      }], { session });

      createdOrder = order[0];
    });

    res.status(201).json({
      order: {
        id: createdOrder._id,
        customerName: createdOrder.customerName,
        customerEmail: createdOrder.customerEmail,
        customerPhone: createdOrder.customerPhone,
        deliveryAddress: createdOrder.deliveryAddress,
        items: createdOrder.items.map(i => ({
          productId: i.productId, quantity: i.quantity, sellingPrice: i.sellingPrice
        })),
        totalAmount: createdOrder.totalAmount,
        status: createdOrder.status,
        expiresAt: createdOrder.expiresAt,
        orderSource: createdOrder.orderSource,
        createdAt: createdOrder.createdAt
      }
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



const crypto = require('crypto');
const PaymentTransaction = require('../models/PaymentTransaction');

const cancelOrder = async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    let result = null;

    await session.withTransaction(async () => {
      const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' }).session(session);
      if (!tenant) {
        const err = new Error('Storefront not found');
        err.statusCode = 404;
        throw err;
      }

      if (!secretService.isPaymentsConfigured(tenant)) {
        const err = new Error('Payments are not configured for this store');
        err.statusCode = 400;
        throw err;
      }

      const order = await Order.findOne({ _id: req.params.orderId, tenantId: tenant._id }).session(session);
      if (!order) {
        const err = new Error('Order not found');
        err.statusCode = 404;
        throw err;
      }

      if (order.status === 'CANCELLED') {
        result = { alreadyCancelled: true, orderId: order._id };
        return;
      }

      const cancelledOrder = await Order.findOneAndUpdate(
        { _id: req.params.orderId, tenantId: tenant._id, status: 'PENDING_PAYMENT' },
        { status: 'CANCELLED' },
        { session, returnDocument: 'after' }
      );

      if (!cancelledOrder) {
        const err = new Error('Only PENDING_PAYMENT orders can be cancelled');
        err.statusCode = 400;
        throw err;
      }

      await stockService.release(tenant._id, cancelledOrder.items, cancelledOrder._id, session);
      result = { alreadyCancelled: false, orderId: cancelledOrder._id };
    });

    if (result.alreadyCancelled) {
      return res.json({ message: 'Order already cancelled', orderId: result.orderId });
    }

    res.json({ message: 'Order cancelled successfully', orderId: result.orderId, status: 'CANCELLED' });
  } catch (error) {
    if (error.statusCode) {
      res.status(error.statusCode);
    }
    next(error);
  } finally {
    await session.endSession();
  }
};

const createPayment = async (req, res, next) => {
  try {
    const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' });
    if (!tenant) {
      res.status(404);
      throw new Error('Storefront not found');
    }

    if (!secretService.isPaymentsConfigured(tenant)) {
      res.status(400);
      throw new Error('Razorpay is not configured for this business');
    }

    const order = await Order.findOne({ _id: req.params.orderId, tenantId: tenant._id });
    if (!order) {
      res.status(404);
      throw new Error('Order not found');
    }

    if (order.status !== 'PENDING_PAYMENT') {
      res.status(400);
      throw new Error('Order is not eligible for payment');
    }

    if (Date.now() > order.expiresAt.getTime()) {
      res.status(400);
      throw new Error('Reservation has expired');
    }

    const existingTx = await PaymentTransaction.findOne({ orderId: order._id, status: 'CREATED' });
    let razorpayOrderId;

    if (existingTx) {
      razorpayOrderId = existingTx.razorpayOrderId;
    } else {
      const keySecret = secretService.decryptSecret(tenant.razorpayKeySecretEncrypted);
      const rzp = razorpayClient.createClient(tenant.razorpayKeyId, keySecret);

      let rzpOrder;
      try {
        rzpOrder = await rzp.orders.create({
          amount: Math.round(order.totalAmount * 100), // convert to paise
          currency: 'INR',
          receipt: order._id.toString()
        });
      } catch {
        return res.status(502).json({ message: 'Could not start the payment. Please try again.' });
      }

      razorpayOrderId = rzpOrder.id;

      await PaymentTransaction.create({
        tenantId: tenant._id,
        orderId: order._id,
        razorpayOrderId: rzpOrder.id,
        amount: order.totalAmount,
        currency: 'INR',
        status: 'CREATED'
      });
    }

    res.json({
      keyId: tenant.razorpayKeyId,
      razorpayOrderId,
      amount: order.totalAmount,
      currency: 'INR',
      orderId: order._id
    });
  } catch (error) {
    next(error);
  }
};

const verifyPayment = async (req, res, next) => {
  try {
    const tenant = await Tenant.findOne({ slug: req.params.slug, status: 'ACTIVE' });
    if (!tenant) {
      res.status(404);
      throw new Error('Storefront not found');
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      res.status(400);
      throw new Error('Missing payment verification details');
    }

    if (!secretService.isPaymentsConfigured(tenant)) {
      res.status(400);
      throw new Error('Razorpay is not configured for this business');
    }

    const keySecret = secretService.decryptSecret(tenant.razorpayKeySecretEncrypted);
    const expectedSignature = crypto.createHmac('sha256', keySecret)
      .update(razorpay_order_id + '|' + razorpay_payment_id)
      .digest('hex');

    if (!secretService.safeCompareHex(expectedSignature, razorpay_signature)) {
      res.status(400);
      throw new Error('Invalid payment signature');
    }

    const result = await paymentService.applySuccessfulPayment({
      tenantId: tenant._id,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      eventType: 'PAYMENT_VERIFIED',
      lateEventType: 'PAYMENT_RECEIVED_LATE_OR_INVALID',
      payload: req.body
    });

    if (result.notFound) {
      res.status(404);
      throw new Error('Payment transaction not found');
    }

    if (result.alreadyProcessed) {
      return res.json({ message: 'Payment already processed', status: result.status });
    }

    if (result.manualResolution) {
      return res.json({ message: 'Payment received but requires manual resolution (late or invalid order state)', status: 'MANUAL_RESOLUTION' });
    }

    res.json({ message: 'Payment successful', orderId: result.orderId, status: 'PAID' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getStorefront,
  getProducts,
  getProduct,
  createOrder,
  cancelOrder,
  createPayment,
  verifyPayment
};
