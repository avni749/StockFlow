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

    if (
      typeof customerName !== 'string' ||
      typeof customerEmail !== 'string' ||
      typeof customerPhone !== 'string' ||
      typeof deliveryAddress !== 'string' ||
      !customerName.trim() ||
      !customerEmail.trim() ||
      !customerPhone.trim() ||
      !deliveryAddress.trim()
    ) {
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
      if (
        !item.productId ||
        typeof item.quantity !== 'number' ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        item.quantity > 20
      ) {
        res.status(400);
        throw new Error('Invalid item data: quantity must be a whole number from 1 to 20');
      }
      mergedItemsMap.set(
        String(item.productId),
        (mergedItemsMap.get(String(item.productId)) || 0) + item.quantity
      );
    }

    const uniqueItems = Array.from(mergedItemsMap.entries()).map(([productId, quantity]) => ({ productId, quantity }));
    if (uniqueItems.length > 20) {
      res.status(400);
      throw new Error('Order cannot contain more than 20 products');
    }
    for (const item of uniqueItems) {
      if (item.quantity > 20) {
        res.status(400);
        throw new Error('Quantity per product cannot exceed 20');
      }
    }

    const normalizedEmail = customerEmail.trim().toLowerCase();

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

      const pendingOrderCount = await Order.countDocuments({
        tenantId: tenant._id,
        customerEmail: normalizedEmail,
        status: 'PENDING_PAYMENT',
        expiresAt: { $gt: new Date() }
      }).session(session);

      if (pendingOrderCount >= 3) {
        const err = new Error('Too many pending orders for this email');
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

      const rawAccessToken = crypto.randomBytes(32).toString('hex');
      const accessTokenHash = crypto.createHash('sha256').update(rawAccessToken).digest('hex');

      const order = await Order.create([{
        _id: orderId,
        tenantId: tenant._id,
        customerName: customerName.trim(),
        customerEmail: normalizedEmail,
        customerPhone: customerPhone.trim(),
        deliveryAddress: deliveryAddress.trim(),
        items: orderItems,
        totalAmount,
        status: 'PENDING_PAYMENT',
        orderSource: 'STOREFRONT',
        expiresAt,
        accessTokenHash
      }], { session });

      createdOrder = { doc: order[0], accessToken: rawAccessToken };
    });

    res.status(201).json({
      order: {
        id: createdOrder.doc._id,
        customerName: createdOrder.doc.customerName,
        customerEmail: createdOrder.doc.customerEmail,
        customerPhone: createdOrder.doc.customerPhone,
        deliveryAddress: createdOrder.doc.deliveryAddress,
        items: createdOrder.doc.items.map(i => ({
          productId: i.productId, quantity: i.quantity, sellingPrice: i.sellingPrice
        })),
        totalAmount: createdOrder.doc.totalAmount,
        status: createdOrder.doc.status,
        expiresAt: createdOrder.doc.expiresAt,
        orderSource: createdOrder.doc.orderSource,
        createdAt: createdOrder.doc.createdAt,
        accessToken: createdOrder.accessToken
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

async function verifyOrderAccess(slug, orderId, rawToken, session = null) {
  if (!mongoose.Types.ObjectId.isValid(orderId) || typeof rawToken !== 'string' || !rawToken) {
    return null;
  }

  const tenantQuery = Tenant.findOne({ slug, status: 'ACTIVE' });
  if (session) tenantQuery.session(session);
  const tenant = await tenantQuery;
  if (!tenant) {
    return null;
  }

  const orderQuery = Order.findOne({ _id: orderId, tenantId: tenant._id }).select('+accessTokenHash');
  if (session) orderQuery.session(session);
  const order = await orderQuery;
  if (!order || !order.accessTokenHash) {
    return null;
  }

  const candidateHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  if (!secretService.safeCompareHex(candidateHash, order.accessTokenHash)) {
    return null;
  }

  return { tenant, order };
}

const getOrderStatus = async (req, res, next) => {
  try {
    const access = await verifyOrderAccess(
      req.params.slug,
      req.params.orderId,
      req.get('x-order-token')
    );
    if (!access) {
      res.status(404);
      throw new Error('Order not found');
    }

    const { tenant, order } = access;
    const productIds = order.items.map(i => i.productId);
    const products = await Product.find({ _id: { $in: productIds }, tenantId: tenant._id }).select('name');
    const productNameMap = new Map(products.map(p => [String(p._id), p.name]));

    const effectiveStatus =
      order.status === 'PENDING_PAYMENT' && Date.now() > order.expiresAt.getTime()
        ? 'EXPIRED'
        : order.status;

    const manualTx = await PaymentTransaction.findOne({
      orderId: order._id,
      tenantId: tenant._id,
      status: 'MANUAL_RESOLUTION'
    }).select('_id');

    res.set('Cache-Control', 'no-store');
    res.json({
      order: {
        id: order._id,
        status: effectiveStatus,
        items: order.items.map(i => ({
          name: productNameMap.get(String(i.productId)) || 'Product',
          quantity: i.quantity,
          price: i.sellingPrice
        })),
        totalAmount: order.totalAmount,
        customerName: order.customerName,
        customerEmail: order.customerEmail,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
        paymentNeedsReview: Boolean(manualTx)
      }
    });
  } catch (error) {
    next(error);
  }
};

const cancelOrder = async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    let result = null;
    const rawToken = req.get('x-order-token');

    await session.withTransaction(async () => {
      const access = await verifyOrderAccess(
        req.params.slug,
        req.params.orderId,
        rawToken,
        session
      );
      if (!access) {
        const err = new Error('Order not found');
        err.statusCode = 404;
        throw err;
      }

      const { tenant, order } = access;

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
    const access = await verifyOrderAccess(
      req.params.slug,
      req.params.orderId,
      req.get('x-order-token')
    );
    if (!access) {
      res.status(404);
      throw new Error('Order not found');
    }

    const { tenant, order } = access;

    if (!secretService.isPaymentsConfigured(tenant)) {
      res.status(400);
      throw new Error('Razorpay is not configured for this business');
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

      try {
        await PaymentTransaction.create({
          tenantId: tenant._id,
          orderId: order._id,
          razorpayOrderId: rzpOrder.id,
          amount: order.totalAmount,
          currency: 'INR',
          status: 'CREATED'
        });
      } catch (err) {
        if (err && err.code === 11000 && (err.keyPattern?.orderId || err.keyValue?.orderId)) {
          const existingCreated = await PaymentTransaction.findOne({ orderId: order._id, status: 'CREATED' });
          if (existingCreated) {
            razorpayOrderId = existingCreated.razorpayOrderId;
          } else {
            const freshOrder = await Order.findById(order._id);
            if (!freshOrder || freshOrder.status !== 'PENDING_PAYMENT') {
              res.status(400);
              throw new Error('Order is not eligible for payment');
            }
            throw err;
          }
        } else {
          throw err;
        }
      }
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

    if (!mongoose.Types.ObjectId.isValid(req.params.orderId)) {
      res.status(404);
      throw new Error('Payment transaction not found');
    }

    const result = await paymentService.applySuccessfulPayment({
      tenantId: tenant._id,
      expectedOrderId: req.params.orderId,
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
  getOrderStatus,
  cancelOrder,
  createPayment,
  verifyPayment
};
