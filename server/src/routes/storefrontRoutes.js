const express = require('express');
const { getStorefront, getProducts, getProduct, createOrder, getOrderStatus, cancelOrder, createPayment, verifyPayment } = require('../controllers/storefrontController');
const { orderLimiter } = require('../middlewares/rateLimiters');

const router = express.Router({ mergeParams: true });

router.get('/', getStorefront);
router.get('/products', getProducts);
router.get('/products/:productId', getProduct);
router.post('/orders', orderLimiter, createOrder);
router.get('/orders/:orderId', getOrderStatus);
router.post('/orders/:orderId/cancel', cancelOrder);
router.post('/orders/:orderId/payment/create', createPayment);
router.post('/orders/:orderId/payment/verify', verifyPayment);

module.exports = router;
