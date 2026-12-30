const Product = require('../models/Product');
const Tenant = require('../models/Tenant');

const getTenantDefaultThreshold = async (tenantId) => {
  const tenant = await Tenant.findById(tenantId).select('businessWideDefaultLowStockThreshold');
  return tenant?.businessWideDefaultLowStockThreshold ?? 10;
};

const mapProduct = (p, defaultThreshold = 10) => ({
  id: p._id,
  name: p.name,
  SKU: p.SKU,
  description: p.description,
  sellingPrice: p.sellingPrice,
  category: p.category,
  image: p.image,
  lowStockThreshold: p.lowStockThreshold,
  effectiveLowStockThreshold: p.lowStockThreshold ?? defaultThreshold,
  status: p.status,
  tenantId: p.tenantId,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt
});

const getProducts = async (req, res, next) => {
  try {
    const [defaultThreshold, products] = await Promise.all([
      getTenantDefaultThreshold(req.user.tenantId),
      Product.find({ tenantId: req.user.tenantId })
    ]);
    res.json({ products: products.map(p => mapProduct(p, defaultThreshold)) });
  } catch (error) {
    next(error);
  }
};

const createProduct = async (req, res, next) => {
  try {
    const { name, SKU, sellingPrice, description, category, image, lowStockThreshold } = req.body;

    if (!name || !SKU || sellingPrice === undefined) {
      res.status(400);
      throw new Error('Please provide name, SKU, and sellingPrice');
    }

    if (typeof sellingPrice !== 'number' || !Number.isFinite(sellingPrice) || sellingPrice < 0) {
      res.status(400);
      throw new Error('sellingPrice must be a number of 0 or more');
    }

    const product = await Product.create({
      name,
      SKU,
      sellingPrice,
      description,
      category,
      image,
      lowStockThreshold,
      tenantId: req.user.tenantId,
    });

    const defaultThreshold = await getTenantDefaultThreshold(req.user.tenantId);
    res.status(201).json({ product: mapProduct(product, defaultThreshold) });
  } catch (error) {
    next(error);
  }
};

const getProduct = async (req, res, next) => {
  try {
    const product = await Product.findOne({ _id: req.params.productId, tenantId: req.user.tenantId });
    if (!product) {
      res.status(404);
      throw new Error('Product not found');
    }
    const defaultThreshold = await getTenantDefaultThreshold(req.user.tenantId);
    res.json({ product: mapProduct(product, defaultThreshold) });
  } catch (error) {
    next(error);
  }
};

const updateProduct = async (req, res, next) => {
  try {
    const { name, SKU, sellingPrice, description, category, image, lowStockThreshold } = req.body;
    
    const product = await Product.findOne({ _id: req.params.productId, tenantId: req.user.tenantId });
    if (!product) {
      res.status(404);
      throw new Error('Product not found');
    }

    if (product.status === 'INACTIVE') {
      res.status(400);
      throw new Error('Cannot edit a deactivated product');
    }

    if (name) product.name = name;
    if (SKU) product.SKU = SKU;
    if (sellingPrice !== undefined) {
      if (typeof sellingPrice !== 'number' || !Number.isFinite(sellingPrice) || sellingPrice < 0) {
        res.status(400);
        throw new Error('sellingPrice must be a number of 0 or more');
      }
      product.sellingPrice = sellingPrice;
    }
    if (description !== undefined) product.description = description;
    if (category !== undefined) product.category = category;
    if (image !== undefined) product.image = image;
    if (lowStockThreshold !== undefined) product.lowStockThreshold = lowStockThreshold;

    await product.save();
    const defaultThreshold = await getTenantDefaultThreshold(req.user.tenantId);
    res.json({ product: mapProduct(product, defaultThreshold) });
  } catch (error) {
    next(error);
  }
};

const deactivateProduct = async (req, res, next) => {
  try {
    const product = await Product.findOne({ _id: req.params.productId, tenantId: req.user.tenantId });
    if (!product) {
      res.status(404);
      throw new Error('Product not found');
    }
    
    product.status = 'INACTIVE';
    await product.save();
    
    const defaultThreshold = await getTenantDefaultThreshold(req.user.tenantId);
    res.json({ product: mapProduct(product, defaultThreshold) });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getProducts,
  createProduct,
  getProduct,
  updateProduct,
  deactivateProduct
};
