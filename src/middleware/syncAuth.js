'use strict';

const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');

/**
 * Timing-safe comparison for API keys.
 */
function keysEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Middleware autentikasi khusus read-only sync endpoint (terpisah dari ADMIN_API_KEY / JWT).
 * Fail-closed: mengembalikan 500 jika SYNC_API_KEY belum dikonfigurasi.
 */
const syncAuth = (req, res, next) => {
  const expectedKey = process.env.SYNC_API_KEY !== undefined
    ? process.env.SYNC_API_KEY
    : config.SYNC_API_KEY;

  if (!expectedKey || !String(expectedKey).trim()) {
    logger.error('Sync endpoint accessed but SYNC_API_KEY is not configured');
    return res.status(500).json({
      success: false,
      message: 'Server configuration error: SYNC_API_KEY is not configured',
    });
  }

  let token = req.headers['x-api-key'];
  if (!token) {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    }
  }

  if (!token || !keysEqual(String(token).trim(), String(expectedKey).trim())) {
    logger.warn('Unauthorized sync API access attempt', { ip: req.ip, path: req.originalUrl });
    return res.status(401).json({
      success: false,
      message: 'Unauthorized',
    });
  }

  return next();
};

module.exports = syncAuth;
