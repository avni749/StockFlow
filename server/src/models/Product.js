const mongoose = require('mongoose');

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
    },
    SKU: {
      type: String,
      required: true,
    },
    description: {
      type: String,
    },
    sellingPrice: {
      type: Number,
      required: true,
    },
    category: {
      type: String,
    },
    image: {
      type: String, // String URL only
    },
    lowStockThreshold: {
      type: Number
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE'],
      default: 'ACTIVE',
    },
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
    },
  },
  { timestamps: true }
);

productSchema.index({ tenantId: 1, SKU: 1 }, { unique: true });

module.exports = mongoose.model('Product', productSchema);
