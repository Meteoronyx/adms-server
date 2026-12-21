'use strict';

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const syncAuth = require('../middleware/syncAuth');
const asyncHandler = require('../middleware/asyncHandler');
const syncController = require('../controllers/syncController');
const logger = require('../utils/logger');

// Rate limiting: maksimal 60 request per menit per IP
const syncLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    logger.warn('Rate limit exceeded on sync attendance-logs', { ip: req.ip });
    res.status(429).json({
      success: false,
      message: 'Terlalu banyak permintaan. Silakan coba lagi beberapa saat lagi.',
    });
  },
});

router.get('/api/sync/attendance-logs', syncLimiter, syncAuth, asyncHandler(syncController.getAttendanceLogs));

module.exports = router;
