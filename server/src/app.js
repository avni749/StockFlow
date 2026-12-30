const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { errorHandler, notFound } = require('./middlewares/errorMiddleware');
const authRoutes = require('./routes/authRoutes');
const adminRoutes = require('./routes/adminRoutes');
const businessRoutes = require('./routes/businessRoutes');
const productRoutes = require('./routes/productRoutes');
const supplierRoutes = require('./routes/supplierRoutes');
const purchaseRoutes = require('./routes/purchaseRoutes');
const inventoryMovementRoutes = require('./routes/inventoryMovementRoutes');
const storefrontRoutes = require('./routes/storefrontRoutes');
const webhookRoutes = require('./routes/webhookRoutes');
const insightsRoutes = require('./routes/insightsRoutes');
const orderRoutes = require('./routes/orderRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');

const app = express();

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(helmet());

function getAllowedOrigins() {
  const configured = (process.env.CLIENT_URL || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (process.env.NODE_ENV !== 'production' && !configured.includes('http://localhost:5173')) {
    configured.push('http://localhost:5173');
  }
  return configured;
}

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const allowed = getAllowedOrigins();
    if (allowed.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Order-Token'],
}));

app.use(express.json({
  limit: '100kb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// Routes
app.use('/api/v1/storefront/:slug', storefrontRoutes);
app.use('/api/v1/webhooks', webhookRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/business/products', productRoutes);
app.use('/api/v1/business/suppliers', supplierRoutes);
app.use('/api/v1/business/purchases', purchaseRoutes);
app.use('/api/v1/business/inventory-movements', inventoryMovementRoutes);
app.use('/api/v1/business/inventory', inventoryRoutes);
app.use('/api/v1/business/insights', insightsRoutes);
app.use('/api/v1/business/orders', orderRoutes);
app.use('/api/v1/business', businessRoutes);

// Root Health/Status Endpoint
app.get('/', (req, res) => {
  res.status(200).json({ message: "StockFlow API is running" });
});

// Generic error handling
app.use(notFound);
app.use(errorHandler);

module.exports = app;
