require('dotenv').config();
const app = require('./src/app');
const connectDB = require('./src/config/db');
const { startScheduler } = require('./src/services/schedulerService');
const Product = require('./src/models/Product');
const PaymentTransaction = require('./src/models/PaymentTransaction');

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    const isConnected = await connectDB();
    if (!isConnected) {
      console.error('MongoDB connection failed. Server exiting.');
      process.exit(1);
    }

    try {
      await Promise.all([
        Product.syncIndexes(),
        PaymentTransaction.syncIndexes(),
      ]);
    } catch (indexErr) {
      console.error(
        `[Index Error] Failed to sync unique indexes (check for existing duplicates): ${indexErr.message}`
      );
    }

    startScheduler();

    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error(`Fatal startup error: ${error.message}`);
    process.exit(1);
  }
};

startServer();
