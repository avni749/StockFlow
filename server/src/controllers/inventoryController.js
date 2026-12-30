const InventoryState = require('../models/InventoryState');
const Tenant = require('../models/Tenant');

const getInventory = async (req, res, next) => {
  try {
    const [tenant, states] = await Promise.all([
      Tenant.findById(req.user.tenantId).select('businessWideDefaultLowStockThreshold'),
      InventoryState.find({ tenantId: req.user.tenantId })
        .populate('productId', 'name SKU status category image description lowStockThreshold')
        .sort({ updatedAt: -1 })
    ]);

    const defaultThreshold = tenant?.businessWideDefaultLowStockThreshold ?? 10;

    const inventory = states.map(state => ({
      id: state._id,
      product: state.productId ? {
        id: state.productId._id,
        name: state.productId.name,
        SKU: state.productId.SKU,
        status: state.productId.status,
        category: state.productId.category,
        image: state.productId.image,
        description: state.productId.description,
        lowStockThreshold: state.productId.lowStockThreshold ?? defaultThreshold
      } : null,
      available: state.available,
      reserved: state.reserved,
      sold: state.sold,
      total: state.available + state.reserved + state.sold,
      updatedAt: state.updatedAt
    }));

    res.json({ inventory });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getInventory
};
