const mongoose = require('mongoose');
const PurchaseRecord = require('../models/PurchaseRecord');
const Product = require('../models/Product');
const Supplier = require('../models/Supplier');
const stockService = require('../services/stockService');

const mapPurchase = (p) => {
  const totalCost = Math.round(
    p.items.reduce((sum, i) => sum + i.quantity * i.purchasePrice, 0) * 100
  ) / 100;
  return {
    id: p._id,
    supplierId: p.supplierId,
    status: p.status,
    items: p.items.map(i => ({
      id: i._id,
      productId: i.productId,
      quantity: i.quantity,
      purchasePrice: i.purchasePrice
    })),
    totalCost,
    purchaseDate: p.purchaseDate,
    tenantId: p.tenantId,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt
  };
};

const getPurchases = async (req, res, next) => {
  try {
    const purchases = await PurchaseRecord.find({ tenantId: req.user.tenantId });
    res.json({ purchases: purchases.map(mapPurchase) });
  } catch (error) {
    next(error);
  }
};

const getPurchase = async (req, res, next) => {
  try {
    const purchase = await PurchaseRecord.findOne({ _id: req.params.purchaseId, tenantId: req.user.tenantId });
    if (!purchase) {
      res.status(404);
      throw new Error('Purchase not found');
    }
    res.json({ purchase: mapPurchase(purchase) });
  } catch (error) {
    next(error);
  }
};

const createPurchase = async (req, res, next) => {
  try {
    const { supplierId, items } = req.body;
    
    if (!supplierId || !items || !Array.isArray(items) || items.length === 0) {
      res.status(400);
      throw new Error('Please provide supplierId and items');
    }

    // Validate supplier
    const supplier = await Supplier.findOne({ _id: supplierId, tenantId: req.user.tenantId });
    if (!supplier) {
      res.status(404);
      throw new Error('Supplier not found');
    }
    if (supplier.status === 'INACTIVE') {
      res.status(400);
      throw new Error('Cannot use an INACTIVE supplier');
    }

    // Validate products
    for (const item of items) {
      if (
        !item.productId ||
        typeof item.quantity !== 'number' ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        typeof item.purchasePrice !== 'number' ||
        !Number.isFinite(item.purchasePrice) ||
        item.purchasePrice < 0
      ) {
        res.status(400);
        throw new Error('Invalid item data');
      }
      const product = await Product.findOne({ _id: item.productId, tenantId: req.user.tenantId });
      if (!product) {
        res.status(404);
        throw new Error(`Product ${item.productId} not found`);
      }
      if (product.status === 'INACTIVE') {
        res.status(400);
        throw new Error(`Cannot use INACTIVE product ${item.productId}`);
      }
    }

    const purchase = await PurchaseRecord.create({
      tenantId: req.user.tenantId,
      supplierId,
      items
    });

    res.status(201).json({ purchase: mapPurchase(purchase) });
  } catch (error) {
    next(error);
  }
};

const updatePurchase = async (req, res, next) => {
  try {
    const purchase = await PurchaseRecord.findOne({ _id: req.params.purchaseId, tenantId: req.user.tenantId });
    if (!purchase) {
      res.status(404);
      throw new Error('Purchase not found');
    }
    
    if (purchase.status !== 'PENDING') {
      res.status(400);
      throw new Error('Only PENDING purchases can be updated');
    }

    const { supplierId, items } = req.body;
    
    if (supplierId) {
      const supplier = await Supplier.findOne({ _id: supplierId, tenantId: req.user.tenantId });
      if (!supplier || supplier.status === 'INACTIVE') {
        res.status(400);
        throw new Error('Invalid or INACTIVE supplier');
      }
      purchase.supplierId = supplierId;
    }

    if (items && Array.isArray(items) && items.length > 0) {
      for (const item of items) {
        if (
          !item.productId ||
          typeof item.quantity !== 'number' ||
          !Number.isInteger(item.quantity) ||
          item.quantity < 1 ||
          typeof item.purchasePrice !== 'number' ||
          !Number.isFinite(item.purchasePrice) ||
          item.purchasePrice < 0
        ) {
          res.status(400);
          throw new Error('Invalid item data');
        }
        const product = await Product.findOne({ _id: item.productId, tenantId: req.user.tenantId });
        if (!product || product.status === 'INACTIVE') {
          res.status(400);
          throw new Error('Invalid or INACTIVE product');
        }
      }
      purchase.items = items;
    }

    await purchase.save();
    res.json({ purchase: mapPurchase(purchase) });
  } catch(error) {
    next(error);
  }
};

const receivePurchase = async (req, res, next) => {
  const session = await mongoose.startSession();
  try {
    let receivedPurchase = null;

    await session.withTransaction(async () => {
      const purchase = await PurchaseRecord.findOne({ _id: req.params.purchaseId, tenantId: req.user.tenantId }).session(session);

      if (!purchase) {
        const err = new Error('Purchase not found');
        err.statusCode = 404;
        throw err;
      }

      if (purchase.status === 'RECEIVED') {
        const err = new Error('Purchase has already been received');
        err.statusCode = 400;
        throw err;
      }

      purchase.status = 'RECEIVED';
      await purchase.save({ session });

      for (const item of purchase.items) {
        const product = await Product.findOne({ _id: item.productId, tenantId: req.user.tenantId }).session(session);
        if (!product) {
          const err = new Error(`Product ${item.productId} not found during receive`);
          err.statusCode = 400;
          throw err;
        }
      }

      await stockService.receive(req.user.tenantId, purchase.items, purchase._id, session);
      receivedPurchase = purchase;
    });

    res.json({ purchase: mapPurchase(receivedPurchase) });
  } catch (error) {
    if (error.statusCode) {
      res.status(error.statusCode);
    }
    next(error);
  } finally {
    await session.endSession();
  }
};

module.exports = {
  getPurchases,
  getPurchase,
  createPurchase,
  updatePurchase,
  receivePurchase
};
