'use strict';

const queries = require('../db/queries');
const logger = require('../utils/logger');

const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;

/**
 * Validasi format timestamp SQL sederhana (YYYY-MM-DD HH:mm:ss[.uuuuuu]).
 */
function normalizeTimestampParam(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim().replace('T', ' ');
  if (!TIMESTAMP_REGEX.test(trimmed)) return null;
  return trimmed;
}

/**
 * Default cutoff: hari ini jam 00:00:00 (waktu lokal server).
 */
function getDefaultSince() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d} 00:00:00`;
}

/**
 * GET /api/sync/attendance-logs
 * Endpoint read-only ringan untuk pull-based incremental sync ke Spot.
 */
exports.getAttendanceLogs = async (req, res) => {
  const rawLimit = req.query.limit !== undefined ? parseInt(req.query.limit, 10) : 500;
  if (Number.isNaN(rawLimit) || rawLimit < 1 || rawLimit > 2000) {
    return res.status(400).json({
      success: false,
      message: 'Parameter "limit" harus berupa angka antara 1 dan 2000',
    });
  }

  let since;
  if (req.query.since !== undefined && String(req.query.since).trim() !== '') {
    since = normalizeTimestampParam(String(req.query.since));
    if (!since) {
      return res.status(400).json({
        success: false,
        message: 'Parameter "since" tidak valid (format: YYYY-MM-DD HH:mm:ss[.uuuuuu])',
      });
    }
  } else {
    since = getDefaultSince();
  }

  const afterSn = req.query.after_sn ? String(req.query.after_sn).trim() : null;
  const afterPin = req.query.after_pin ? String(req.query.after_pin).trim() : null;
  const rawAfterCheckTime = req.query.after_check_time ? String(req.query.after_check_time).trim() : null;

  const providedTieBreakers = [afterSn, afterPin, rawAfterCheckTime].filter(Boolean).length;
  if (providedTieBreakers > 0 && providedTieBreakers < 3) {
    return res.status(400).json({
      success: false,
      message: 'Parameter tie-breaker "after_sn", "after_pin", dan "after_check_time" harus dikirim lengkap bertiga',
    });
  }

  let afterCheckTime = null;
  if (rawAfterCheckTime) {
    afterCheckTime = normalizeTimestampParam(rawAfterCheckTime);
    if (!afterCheckTime) {
      return res.status(400).json({
        success: false,
        message: 'Parameter "after_check_time" tidak valid (format: YYYY-MM-DD HH:mm:ss)',
      });
    }
  }

  const sn = req.query.sn ? String(req.query.sn).trim() : null;

  const { rows, hasMore } = await queries.getAttendanceLogsForSync({
    since,
    afterSn,
    afterPin,
    afterCheckTime,
    sn,
    limit: rawLimit,
  });

  const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
  const nextCursor = lastRow
    ? {
        received_at: lastRow.received_at,
        device_sn: lastRow.device_sn,
        user_pin: lastRow.user_pin,
        check_time: lastRow.check_time,
      }
    : null;

  logger.debug('Sync attendance logs fetched', {
    since,
    count: rows.length,
    has_more: hasMore,
    ip: req.ip,
  });

  return res.json({
    success: true,
    count: rows.length,
    has_more: hasMore,
    next_cursor: nextCursor,
    logs: rows,
  });
};
