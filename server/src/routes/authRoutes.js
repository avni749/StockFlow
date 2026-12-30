const express = require('express');
const { registerBusiness, login } = require('../controllers/authController');
const { loginLimiter, registerLimiter } = require('../middlewares/rateLimiters');
const router = express.Router();

router.post('/register', registerLimiter, registerBusiness);
router.post('/login', loginLimiter, login);

module.exports = router;
