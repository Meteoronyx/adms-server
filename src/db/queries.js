'use strict';

const db = require('./connection');
const config = require('../config');
const constants = require('../config/constants');
const logger = require('../utils/logger');

/**
 * Normalizes opdId parameter for PostgreSQL ANY($N::uuid[]) filter:
 * - null / undefined / '' -> null (no filter)
 * - string -> [string]
 * - string[] -> string[] (even if empty [], so ANY('{}'::uuid[]) returns 0 rows safely)
 */
const normalizeOpdFilter = (opdId) => {
  if (opdId === null || opdId === undefined || opdId === '') return null;
  if (Array.isArray(opdId)) return opdId;
  return [String(opdId)];
};

// Device operations
const upsertDevice = async (sn, ip, timezone = config.DEVICE.DEFAULT_TIMEZONE) => {
  const query = `
    INSERT INTO devices (sn, ip_address, timezone, last_activity, name, verified)
    VALUES ($1, $2, $3, NOW(), $1, FALSE)
    ON CONFLICT (sn) DO UPDATE SET
      ip_address = EXCLUDED.ip_address,
      timezone = EXCLUDED.timezone,
      last_activity = NOW()
    RETURNING sn
  `;
  return db.query(query, [sn, ip, timezone]);
};

const updateDeviceInfo = async (sn, info) => {
  const updates = [];
  const values = [];
  let paramCount = 1;

  if (info.deviceName !== undefined) {
    updates.push(`name = $${paramCount}`);
    values.push(info.deviceName);
    paramCount++;
  }
  if (info.mac !== undefined) {
    updates.push(`mac = $${paramCount}`);
    values.push(info.mac);
    paramCount++;
  }
  if (info.userCount !== undefined) {
    updates.push(`user_count = $${paramCount}`);
    values.push(info.userCount);
    paramCount++;
  }
  if (info.transactionCount !== undefined) {
    updates.push(`transaction_count = $${paramCount}`);
    values.push(info.transactionCount);
    paramCount++;
  }
  if (info.mainTime !== undefined) {
    updates.push(`main_time = $${paramCount}`);
    values.push(info.mainTime);
    paramCount++;
  }
  if (info.platform !== undefined) {
    updates.push(`platform = $${paramCount}`);
    values.push(info.platform);
    paramCount++;
  }
  if (info.fwVersion !== undefined) {
    updates.push(`fw_version = $${paramCount}`);
    values.push(info.fwVersion);
    paramCount++;
  }
  if (info.ipAddress !== undefined) {
    updates.push(`ip_address = $${paramCount}`);
    values.push(info.ipAddress);
    paramCount++;
  }

  if (updates.length === 0) return null;

  values.push(sn);
  const query = `
    UPDATE devices 
    SET ${updates.join(', ')}, last_activity = NOW()
    WHERE sn = $${paramCount}
  `;
  return db.query(query, values);
};

// Attendance logs operations - BULK INSERT
const insertAttendanceLogs = async (sn, logs) => {
  if (logs.length === 0) return;

  const startTime = Date.now();
  const timeRange = {
    earliest: logs[0].checkTime,
    latest: logs[logs.length - 1].checkTime
  };

  try {
    // Build values for bulk insert
    const values = [];
    const params = [];
    let paramCount = 1;

    for (const log of logs) {
      values.push(`($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5})`);
      params.push(sn, log.userPin, log.checkTime, log.status, log.verifyMode, new Date());
      paramCount += 6;
    }

    const query = `
      INSERT INTO attendance_logs (device_sn, user_pin, check_time, status, verify_mode, received_at)
      VALUES ${values.join(', ')}
      ON CONFLICT (device_sn, user_pin, check_time) DO NOTHING
    `;

    const result = await db.query(query, params);
    const duration = Date.now() - startTime;

    // Log successful insert with metrics
    logger.info('Attendance logs inserted successfully', {
      sn: sn,
      log_count: logs.length,
      time_range: `${timeRange.earliest} to ${timeRange.latest}`,
      duration_ms: duration,
      affected_rows: result.rowCount
    });

    // Warning if query is slow (> 2 seconds)
    if (duration > 2000) {
      logger.warn('Slow attendance logs insert detected', {
        sn: sn,
        log_count: logs.length,
        duration_ms: duration
      });
    }

    return result;
  } catch (err) {
    const duration = Date.now() - startTime;

    // Log detailed error information
    logger.error('Failed to insert attendance logs', {
      sn: sn,
      log_count: logs.length,
      time_range: `${timeRange.earliest} to ${timeRange.latest}`,
      duration_ms: duration,
      error: err.message,
      code: err.code,
      hint: err.hint,
      detail: err.detail,
      stack: err.stack
    });

    throw err;
  }
};

// Get device verification status
const getDeviceVerificationStatus = async (sn) => {
  const query = `
    SELECT verified FROM devices WHERE sn = $1
  `;
  const result = await db.query(query, [sn]);
  if (result.rows.length === 0) {
    return false;
  }
  return result.rows[0].verified;
};

// Get device info for admin
const getDeviceInfo = async (sn) => {
  const query = `
    SELECT d.sn, d.name, d.device_name, d.last_activity, d.status, d.ip_address, d.verified, d.transaction_count, d.opd_id, d.nama_opd, d.kdunker,
           po.id AS parent_opd_id, po.nama_opd AS parent_nama_opd
    FROM devices_with_status d
    LEFT JOIN opds po ON d.kdunker IS NOT NULL
      AND NOT (d.kdunker LIKE '%00000000000' AND length(d.kdunker) = 15)
      AND po.kdunker = SUBSTRING(d.kdunker FROM 1 FOR 4) || '00000000000'
      AND po.deleted_at IS NULL
    WHERE d.sn = $1
  `;
  const result = await db.query(query, [sn]);
  if (result.rows.length === 0) {
    return null;
  }
  return result.rows[0];
};

// Get OPD id of a device (cheap lookup for socket broadcast scoping)
const getDeviceOpdId = async (sn) => {
  const result = await db.query('SELECT opd_id FROM devices WHERE sn = $1', [sn]);
  return result.rows[0]?.opd_id || null;
};

// Check if initial sync is completed
const getInitialSyncStatus = async (sn) => {
  const query = `
    SELECT initial_sync_completed FROM devices WHERE sn = $1
  `;
  const result = await db.query(query, [sn]);
  if (result.rows.length === 0) {
    return false;
  }
  return result.rows[0].initial_sync_completed;
};

// Mark initial sync as completed
const markInitialSyncCompleted = async (sn) => {
  const query = `
    UPDATE devices SET initial_sync_completed = TRUE WHERE sn = $1
  `;
  return db.query(query, [sn]);
};

// Reset initial sync (for admin reupload)
const resetInitialSync = async (sn) => {
  const query = `
    UPDATE devices SET initial_sync_completed = FALSE WHERE sn = $1
  `;
  return db.query(query, [sn]);
};

// Verify a device
const verifyDevice = async (sn) => {
  const query = `
    UPDATE devices SET verified = TRUE WHERE sn = $1
  `;
  return db.query(query, [sn]);
};

// Unverify a device
const unverifyDevice = async (sn) => {
  const query = `
    UPDATE devices SET verified = FALSE WHERE sn = $1
  `;
  return db.query(query, [sn]);
};

// Update device details (name and/or OPD mapping)
const updateDeviceDetails = async (sn, { deviceName, opdId }) => {
  const updates = [];
  const params = [];
  let idx = 1;
  if (deviceName !== undefined) {
    updates.push(`device_name = $${idx++}`);
    params.push(deviceName ? deviceName.trim() : null);
  }
  if (opdId !== undefined) {
    updates.push(`opd_id = $${idx++}`);
    params.push(opdId || null);
  }
  if (updates.length === 0) return;
  params.push(sn);
  const query = `UPDATE devices SET ${updates.join(', ')} WHERE sn = $${idx}`;
  return db.query(query, params);
};

// Update device name (admin-set label, works for unverified devices too)
const updateDeviceName = async (sn, deviceName) => {
  return updateDeviceDetails(sn, { deviceName });
};

// Get all devices (with optional OPD scoping filter: single UUID or array of UUIDs)
const getAllDevices = async (opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query = `
    SELECT d.sn, d.name, d.device_name, d.ip_address, d.last_activity, d.status, d.verified, d.initial_sync_completed, d.transaction_count, d.opd_id, d.nama_opd, d.kdunker,
           po.id AS parent_opd_id, po.nama_opd AS parent_nama_opd
    FROM devices_with_status d
    LEFT JOIN opds po ON d.kdunker IS NOT NULL
      AND NOT (d.kdunker LIKE '%00000000000' AND length(d.kdunker) = 15)
      AND po.kdunker = SUBSTRING(d.kdunker FROM 1 FOR 4) || '00000000000'
      AND po.deleted_at IS NULL
  `;
  const params = [];
  if (opdIds) {
    params.push(opdIds);
    query += ` WHERE d.opd_id = ANY($1::uuid[])`;
  }
  // Urutan sengaja statis (SN) agar baris tidak bergeser saat heartbeat
  // perangkat memperbarui last_activity.
  query += ` ORDER BY d.sn ASC`;
  const result = await db.query(query, params);
  return result.rows;
};

// Get offline devices (with optional OPD scoping filter: single UUID or array of UUIDs)
const getOfflineDevices = async (opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query = `
    SELECT d.sn, d.name, d.device_name, d.ip_address, d.last_activity, d.status, d.verified, d.initial_sync_completed, d.opd_id, d.nama_opd, d.kdunker,
           po.id AS parent_opd_id, po.nama_opd AS parent_nama_opd
    FROM devices_with_status d
    LEFT JOIN opds po ON d.kdunker IS NOT NULL
      AND NOT (d.kdunker LIKE '%00000000000' AND length(d.kdunker) = 15)
      AND po.kdunker = SUBSTRING(d.kdunker FROM 1 FOR 4) || '00000000000'
      AND po.deleted_at IS NULL
    WHERE d.status = 'offline'
  `;
  const params = [];
  if (opdIds) {
    params.push(opdIds);
    query += ` AND d.opd_id = ANY($1::uuid[])`;
  }
  // Sama seperti getAllDevices: urutan statis supaya stabil di UI.
  query += ` ORDER BY d.sn ASC`;
  const result = await db.query(query, params);
  return result.rows;
};

// Get minimal device status list for public view (excluding IP, kdunker, tokens, internal sync flags)
const getPublicDevicesStatus = async () => {
  const query = `
    SELECT d.sn, d.name, d.device_name, d.last_activity, d.status, d.nama_opd,
           po.nama_opd AS parent_nama_opd
    FROM devices_with_status d
    LEFT JOIN opds po ON d.kdunker IS NOT NULL
      AND NOT (d.kdunker LIKE '%00000000000' AND length(d.kdunker) = 15)
      AND po.kdunker = SUBSTRING(d.kdunker FROM 1 FOR 4) || '00000000000'
      AND po.deleted_at IS NULL
    ORDER BY CASE WHEN d.status = 'online' THEN 1 ELSE 2 END ASC, COALESCE(d.device_name, d.name) ASC
  `;
  const result = await db.query(query);
  return result.rows;
};

// Insert a command into queue
const insertCommand = async (sn, commandType, params = {}) => {
  const query = `
    INSERT INTO device_commands (device_sn, command_type, command_params, created_at)
    VALUES ($1, $2, $3, $4)
    RETURNING id, device_sn, command_type, command_params, status, created_at
  `;
  const result = await db.query(query, [sn, commandType, JSON.stringify(params), new Date()]);
  return result.rows[0];
};

// Atomically claim next pending command for a device (FIFO) to prevent duplicate dispatch
const claimNextPendingCommand = async (sn) => {
  const query = `
    UPDATE device_commands
    SET status = 'executed', executed_at = NOW()
    WHERE id = (
      SELECT id
      FROM device_commands
      WHERE device_sn = $1 AND status = 'pending'
      ORDER BY created_at ASC, id ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, device_sn, command_type, command_params, created_at
  `;
  const result = await db.query(query, [sn]);
  return result.rows[0] || null;
};

// Get next pending command for a device (FIFO)
const getNextPendingCommand = async (sn) => {
  const query = `
    SELECT id, device_sn, command_type, command_params, created_at
    FROM device_commands
    WHERE device_sn = $1 AND status = 'pending'
    ORDER BY created_at ASC
    LIMIT 1
  `;
  const result = await db.query(query, [sn]);
  return result.rows[0] || null;
};

// Mark command as executed
const markCommandExecuted = async (id) => {
  const query = `
    UPDATE device_commands
    SET status = 'executed', executed_at = $2
    WHERE id = $1
  `;
  return db.query(query, [id, new Date()]);
};

// Get all pending commands (for admin view, with optional OPD scoping filter)
const getAllPendingCommands = async (opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  const query = `
    SELECT dc.id, dc.device_sn, dc.command_type, dc.command_params, dc.status, dc.created_at, dc.executed_at, d.device_name as device_name
    FROM device_commands dc
    LEFT JOIN devices d ON dc.device_sn = d.sn
    WHERE dc.status = 'pending'
      ${opdIds ? `AND d.opd_id = ANY($1::uuid[])` : ''}
    ORDER BY dc.created_at ASC
  `;
  const params = opdIds ? [opdIds] : [];
  const result = await db.query(query, params);
  return result.rows;
};

// Get device commands with pagination, filtering, and OPD scoping
const getDeviceCommands = async ({
  opdId = null,
  status = 'pending',
  search = null,
  commandType = null,
  limit = 25,
  offset = 0,
  all = false
} = {}) => {
  const opdIds = normalizeOpdFilter(opdId);
  const conditions = [];
  const params = [];
  let paramIdx = 1;

  if (opdIds) {
    conditions.push(`d.opd_id = ANY($${paramIdx++}::uuid[])`);
    params.push(opdIds);
  }

  if (status && status !== 'all') {
    conditions.push(`dc.status = $${paramIdx++}`);
    params.push(status);
  }

  if (commandType && commandType !== 'all') {
    conditions.push(`dc.command_type = $${paramIdx++}`);
    params.push(commandType);
  }

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    conditions.push(`(
      dc.device_sn ILIKE $${paramIdx} OR
      d.device_name ILIKE $${paramIdx} OR
      dc.command_type ILIKE $${paramIdx} OR
      dc.id::text ILIKE $${paramIdx}
    )`);
    params.push(s);
    paramIdx++;
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countQuery = `
    SELECT COUNT(*)::integer AS total
    FROM device_commands dc
    LEFT JOIN devices d ON dc.device_sn = d.sn
    ${whereClause}
  `;

  let dataQuery = `
    SELECT dc.id, dc.device_sn, dc.command_type, dc.command_params, dc.status, dc.created_at, dc.executed_at, d.device_name as device_name
    FROM device_commands dc
    LEFT JOIN devices d ON dc.device_sn = d.sn
    ${whereClause}
    ORDER BY dc.created_at DESC, dc.id DESC
  `;

  const dataParams = [...params];
  if (!all) {
    dataQuery += ` LIMIT $${paramIdx++} OFFSET $${paramIdx++}`;
    dataParams.push(limit, offset);
  }

  const [countRes, dataRes] = await Promise.all([
    db.query(countQuery, params),
    db.query(dataQuery, dataParams)
  ]);

  return {
    rows: dataRes.rows,
    total: countRes.rows[0] ? parseInt(countRes.rows[0].total, 10) : 0
  };
};

// Get count of pending commands (for dashboard / quick status)
const getPendingCommandsCount = async (opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  const query = `
    SELECT COUNT(*)::integer AS count
    FROM device_commands dc
    ${opdIds ? `JOIN devices d ON dc.device_sn = d.sn WHERE dc.status = 'pending' AND d.opd_id = ANY($1::uuid[])` : `WHERE dc.status = 'pending'`}
  `;
  const params = opdIds ? [opdIds] : [];
  const result = await db.query(query, params);
  return result.rows[0] ? parseInt(result.rows[0].count, 10) : 0;
};

// Upsert pegawai (master data only - privilege/password moved to device mapping)
const upsertPegawai = async (userData) => {
  const query = `
    INSERT INTO pegawai (pin, name, card, group_no, timezone, verify_mode, updated_at, deleted_at)
    VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL)
    ON CONFLICT (pin) DO UPDATE SET
      name = CASE 
        WHEN EXCLUDED.name IS NOT NULL AND EXCLUDED.name != '' THEN EXCLUDED.name
        ELSE pegawai.name
      END,
      card = CASE 
        WHEN EXCLUDED.card IS NOT NULL AND EXCLUDED.card != '' THEN EXCLUDED.card
        ELSE pegawai.card
      END,
      group_no = EXCLUDED.group_no,
      timezone = EXCLUDED.timezone,
      verify_mode = EXCLUDED.verify_mode,
      updated_at = NOW(),
      deleted_at = NULL
    WHERE
      (EXCLUDED.name IS NOT NULL AND EXCLUDED.name != '' AND pegawai.name IS DISTINCT FROM EXCLUDED.name) OR
      (EXCLUDED.card IS NOT NULL AND EXCLUDED.card != '' AND pegawai.card IS DISTINCT FROM EXCLUDED.card) OR
      pegawai.group_no IS DISTINCT FROM EXCLUDED.group_no OR
      pegawai.timezone IS DISTINCT FROM EXCLUDED.timezone OR
      pegawai.verify_mode IS DISTINCT FROM EXCLUDED.verify_mode OR
      pegawai.deleted_at IS NOT NULL
    RETURNING pin
  `;
  return db.query(query, [
    userData.pin,
    userData.name,
    userData.card,
    userData.groupNo,
    userData.timezone,
    userData.verifyMode
  ]);
};

// Upsert pegawai-device mapping
const upsertPegawaiDeviceMapping = async (pin, deviceSN, deviceName, privilege = 0, password = null) => {
  const query = `
    INSERT INTO pegawai_device_mapping (pegawai_pin, device_sn, device_name, privilege, password, synced_at, updated_at, deleted_at)
    VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NULL)
    ON CONFLICT (pegawai_pin, device_sn) DO UPDATE SET
      device_name = CASE 
        WHEN EXCLUDED.device_name IS NOT NULL AND EXCLUDED.device_name != '' THEN EXCLUDED.device_name
        ELSE pegawai_device_mapping.device_name
      END,
      privilege = EXCLUDED.privilege,
      password = CASE 
        WHEN EXCLUDED.password IS NOT NULL AND EXCLUDED.password != '' THEN EXCLUDED.password
        ELSE pegawai_device_mapping.password
      END,
      synced_at = NOW(),
      updated_at = NOW(),
      deleted_at = NULL
    RETURNING id
  `;
  return db.query(query, [pin, deviceSN, deviceName, privilege, password]);
};

// Ensure pegawai-device mapping exists (for fingerprint sync when USER data hasn't arrived)
const ensurePegawaiDeviceMapping = async (pin, deviceSN) => {
  // First check if pegawai exists
  const checkPegawai = await db.query('SELECT pin FROM pegawai WHERE pin = $1', [pin]);
  if (checkPegawai.rows.length === 0) {
    // Create placeholder pegawai
    await db.query(`
      INSERT INTO pegawai (pin, name, updated_at, deleted_at)
      VALUES ($1, $1, NOW(), NULL)
      ON CONFLICT (pin) DO NOTHING
    `, [pin]);
  } else {
    // If pegawai exists, we should make sure deleted_at is null if it was soft-deleted
    await db.query(`
      UPDATE pegawai SET deleted_at = NULL, updated_at = NOW() WHERE pin = $1 AND deleted_at IS NOT NULL
    `, [pin]);
  }

  // Then ensure mapping exists
  const query = `
    INSERT INTO pegawai_device_mapping (pegawai_pin, device_sn, synced_at, updated_at, deleted_at)
    VALUES ($1, $2, NOW(), NOW(), NULL)
    ON CONFLICT (pegawai_pin, device_sn) DO UPDATE SET
      deleted_at = NULL,
      updated_at = NOW(),
      synced_at = NOW()
    RETURNING id
  `;
  return db.query(query, [pin, deviceSN]);
};

// Upsert fingerprint
const upsertFingerprint = async (pin, deviceSN, fingerId, template) => {
  const query = `
    INSERT INTO pegawai_fingerprints (pegawai_pin, device_sn, finger_id, template, synced_at)
    VALUES ($1, $2, $3, $4, NOW())
    ON CONFLICT (pegawai_pin, device_sn, finger_id) DO UPDATE SET
      template = EXCLUDED.template,
      synced_at = NOW()
    WHERE
      pegawai_fingerprints.template != EXCLUDED.template
    RETURNING id
  `;
  return db.query(query, [pin, deviceSN, fingerId, template]);
};

// Upsert face template
const upsertFace = async (pin, deviceSN, faceId, size = 1214, valid = 1, template) => {
  const query = `
    INSERT INTO pegawai_faces (pegawai_pin, device_sn, face_id, size, valid, template, synced_at)
    VALUES ($1, $2, $3, $4, $5, $6, NOW())
    ON CONFLICT (pegawai_pin, device_sn, face_id) DO UPDATE SET
      size = EXCLUDED.size,
      valid = EXCLUDED.valid,
      template = EXCLUDED.template,
      synced_at = NOW()
    WHERE
      pegawai_faces.template != EXCLUDED.template OR
      pegawai_faces.size != EXCLUDED.size OR
      pegawai_faces.valid != EXCLUDED.valid
    RETURNING id
  `;
  return db.query(query, [pin, deviceSN, faceId, size, valid, template]);
};

// Get pegawai with fingerprint & face summary across all devices
const getPegawaiWithFingerprints = async (pin, opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  const pegawaiQuery = `
    SELECT e.*, 
           (SELECT COUNT(*) FROM pegawai_fingerprints ef WHERE ef.pegawai_pin = e.pin) as total_fingerprints,
           (SELECT COUNT(*) FROM pegawai_faces efc WHERE efc.pegawai_pin = e.pin) as total_faces
    FROM pegawai e
    WHERE e.pin = $1 AND e.deleted_at IS NULL
      ${opdIds ? `AND (e.opd_id = ANY($2::uuid[]) OR EXISTS (
        SELECT 1 FROM pegawai_device_mapping pdm
        JOIN devices dv ON pdm.device_sn = dv.sn
        WHERE pdm.pegawai_pin = e.pin AND pdm.deleted_at IS NULL AND dv.opd_id = ANY($2::uuid[])
      ))` : ''}
  `;
  const pegawaiParams = opdIds ? [pin, opdIds] : [pin];
  const pegawaiResult = await db.query(pegawaiQuery, pegawaiParams);
  if (pegawaiResult.rows.length === 0) {
    return null;
  }

  const pegawai = pegawaiResult.rows[0];

  // Get device mappings with privilege/password
  const mappingQuery = `
    SELECT edm.device_sn, edm.device_name, edm.privilege, edm.password, edm.synced_at,
           (SELECT COUNT(*) FROM pegawai_fingerprints ef 
            WHERE ef.pegawai_pin = edm.pegawai_pin AND ef.device_sn = edm.device_sn) as fingerprint_count,
           (SELECT COUNT(*) FROM pegawai_faces efc 
            WHERE efc.pegawai_pin = edm.pegawai_pin AND efc.device_sn = edm.device_sn) as face_count
    FROM pegawai_device_mapping edm
    WHERE edm.pegawai_pin = $1 AND edm.deleted_at IS NULL
      ${opdIds ? `AND EXISTS (SELECT 1 FROM devices dv WHERE dv.sn = edm.device_sn AND dv.opd_id = ANY($2::uuid[]))` : ''}
    ORDER BY edm.synced_at DESC
  `;
  const mappingParams = opdIds ? [pin, opdIds] : [pin];
  const mappingResult = await db.query(mappingQuery, mappingParams);

  return {
    ...pegawai,
    devices: mappingResult.rows.map(row => ({
      ...row,
      privilege_label: constants.PRIVILEGES_LEVELS[row.privilege] || 'Unknown'
    }))
  };
};

// Get all pegawai at a specific device (privilege/password from device mapping)
const getPegawaiByDevice = async (deviceSN, limit = null, offset = null, search = null) => {
  let selectQuery = `
    SELECT e.pin, e.name, edm.privilege, edm.password, edm.synced_at,
           (SELECT COUNT(*) FROM pegawai_fingerprints ef 
            WHERE ef.pegawai_pin = e.pin AND ef.device_sn = $1) as fingerprint_count,
           (SELECT COUNT(*) FROM pegawai_faces efc 
            WHERE efc.pegawai_pin = e.pin AND efc.device_sn = $1) as face_count
    FROM pegawai e
    JOIN pegawai_device_mapping edm ON e.pin = edm.pegawai_pin
    WHERE edm.device_sn = $1 AND edm.deleted_at IS NULL AND e.deleted_at IS NULL
  `;
  const params = [deviceSN];

  if (search) {
    params.push(`%${search}%`);
    selectQuery += ` AND (e.name ILIKE $${params.length} OR e.pin ILIKE $${params.length})`;
  }

  selectQuery += ` ORDER BY e.name ASC`;

  if (limit !== null) {
    params.push(limit);
    selectQuery += ` LIMIT $${params.length}`;
  }

  if (offset !== null) {
    params.push(offset);
    selectQuery += ` OFFSET $${params.length}`;
  }

  const result = await db.query(selectQuery, params);

  // Get total count matching current search filter
  let countQuery = `
    SELECT COUNT(*) 
    FROM pegawai e
    JOIN pegawai_device_mapping edm ON e.pin = edm.pegawai_pin
    WHERE edm.device_sn = $1 AND edm.deleted_at IS NULL AND e.deleted_at IS NULL
  `;
  const countParams = [deviceSN];

  if (search) {
    countParams.push(`%${search}%`);
    countQuery += ` AND (e.name ILIKE $${countParams.length} OR e.pin ILIKE $${countParams.length})`;
  }
  const countResult = await db.query(countQuery, countParams);
  const total = parseInt(countResult.rows[0].count, 10);

  // Get overall count mapping (without search filter) for "Pegawai Count" card
  const overallCountQuery = `
    SELECT COUNT(*) 
    FROM pegawai e
    JOIN pegawai_device_mapping edm ON e.pin = edm.pegawai_pin
    WHERE edm.device_sn = $1 AND edm.deleted_at IS NULL AND e.deleted_at IS NULL
  `;
  const overallCountResult = await db.query(overallCountQuery, [deviceSN]);
  const count = parseInt(overallCountResult.rows[0].count, 10);

  const rows = result.rows.map(row => ({
    ...row,
    privilege_label: constants.PRIVILEGES_LEVELS[row.privilege] || 'Unknown'
  }));

  return {
    rows,
    total,
    count
  };
};

// Get fingerprints for transfer
const getPegawaiFingerprints = async (pin, deviceSN) => {
  const query = `
    SELECT ef.finger_id, ef.template, ef.synced_at
    FROM pegawai_fingerprints ef
    WHERE ef.pegawai_pin = $1 AND ef.device_sn = $2
    ORDER BY ef.finger_id ASC
  `;
  const result = await db.query(query, [pin, deviceSN]);
  return result.rows;
};

// Get faces for transfer
const getPegawaiFaces = async (pin, deviceSN) => {
  const query = `
    SELECT face_id, size, valid, template, synced_at
    FROM pegawai_faces
    WHERE pegawai_pin = $1 AND device_sn = $2
    ORDER BY face_id ASC
  `;
  const result = await db.query(query, [pin, deviceSN]);
  return result.rows;
};

// List all pegawai with pagination, search, and optional OPD scoping filter
const listPegawai = async ({ limit = 25, offset = 0, search = null, opdId = null } = {}) => {
  const opdIds = normalizeOpdFilter(opdId);
  let whereClauses = ['p.deleted_at IS NULL'];
  const params = [];

  if (search && search.trim()) {
    params.push(`%${search.trim()}%`);
    whereClauses.push(`(p.name ILIKE $${params.length} OR p.pin ILIKE $${params.length})`);
  }

  if (opdIds) {
    params.push(opdIds);
    whereClauses.push(`(p.opd_id = ANY($${params.length}::uuid[]) OR EXISTS (
      SELECT 1 FROM pegawai_device_mapping pdm
      JOIN devices dv ON pdm.device_sn = dv.sn
      WHERE pdm.pegawai_pin = p.pin AND pdm.deleted_at IS NULL AND dv.opd_id = ANY($${params.length}::uuid[])
    ))`);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  // Get total count
  const countQuery = `
    SELECT COUNT(*) as count
    FROM pegawai p
    ${whereSql}
  `;
  const countRes = await db.query(countQuery, params);
  const total = parseInt(countRes.rows[0]?.count || 0, 10);

  // Get paginated data
  const dataParams = [...params];
  dataParams.push(limit);
  const limitIdx = dataParams.length;
  dataParams.push(offset);
  const offsetIdx = dataParams.length;

  const dataQuery = `
    SELECT 
      p.pin, 
      p.name, 
      p.card, 
      p.group_no, 
      p.timezone, 
      p.opd_id,
      o.nama_opd, 
      o.kdunker,
      po.id AS parent_opd_id,
      po.nama_opd AS parent_nama_opd,
      (SELECT COUNT(*) FROM pegawai_fingerprints ef WHERE ef.pegawai_pin = p.pin) as total_fingerprints,
      (SELECT COUNT(*) FROM pegawai_faces efc WHERE efc.pegawai_pin = p.pin) as total_faces,
      (SELECT COUNT(*) FROM pegawai_device_mapping pdm WHERE pdm.pegawai_pin = p.pin AND pdm.deleted_at IS NULL) as total_devices
    FROM pegawai p
    LEFT JOIN opds o ON p.opd_id = o.id
    LEFT JOIN opds po ON o.kdunker IS NOT NULL
      AND NOT (o.kdunker LIKE '%00000000000' AND length(o.kdunker) = 15)
      AND po.kdunker = SUBSTRING(o.kdunker FROM 1 FOR 4) || '00000000000'
      AND po.deleted_at IS NULL
    ${whereSql}
    ORDER BY p.name ASC NULLS LAST, p.pin ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const dataRes = await db.query(dataQuery, dataParams);

  return {
    rows: dataRes.rows,
    total
  };
};

// Search pegawai by name using ILIKE (with optional OPD scoping filter)
const searchPegawaiByName = async (name, limit = 10, opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  const query = `
    SELECT p.pin, p.name, p.card, p.group_no, p.timezone,
           (SELECT COUNT(*) FROM pegawai_fingerprints ef WHERE ef.pegawai_pin = p.pin) as total_fingerprints
    FROM pegawai p
    WHERE p.name ILIKE $1 AND p.deleted_at IS NULL
      ${opdIds ? `AND (p.opd_id = ANY($2::uuid[]) OR EXISTS (
        SELECT 1 FROM pegawai_device_mapping pdm
        JOIN devices dv ON pdm.device_sn = dv.sn
        WHERE pdm.pegawai_pin = p.pin AND pdm.deleted_at IS NULL AND dv.opd_id = ANY($2::uuid[])
      ))` : ''}
    ORDER BY p.name ASC
    LIMIT $${opdIds ? 3 : 2}
  `;
  const params = opdIds ? [`%${name}%`, opdIds, limit] : [`%${name}%`, limit];
  const result = await db.query(query, params);
  return result.rows;
};

// Get attendance logs (with optional OPD scoping filter)
const getAttendanceLogs = async (limit = 100, offset = 0, sn = null, pin = null, year = null, month = null, startDate = null, endDate = null, search = null, opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query = `
    SELECT 
      a.device_sn, 
      a.user_pin, 
      a.check_time, 
      a.status, 
      a.verify_mode, 
      a.received_at,
      p.name as pegawai_name,
      d.device_name as device_name,
      d.opd_id as device_opd_id,
      o.nama_opd as nama_opd,
      ap.id as photo_id,
      ap.photo_time as photo_time
    FROM attendance_logs a
    LEFT JOIN pegawai p ON a.user_pin = p.pin
    LEFT JOIN devices d ON a.device_sn = d.sn
    LEFT JOIN opds o ON o.id = d.opd_id
    LEFT JOIN LATERAL (
      SELECT p_img.id, p_img.photo_time
      FROM attendance_photos p_img
      WHERE p_img.device_sn = a.device_sn
        AND p_img.user_pin = a.user_pin
        AND p_img.photo_time BETWEEN a.check_time - INTERVAL '60 seconds' AND a.check_time + INTERVAL '60 seconds'
      ORDER BY ABS(EXTRACT(EPOCH FROM (p_img.photo_time - a.check_time))) ASC
      LIMIT 1
    ) ap ON TRUE
    WHERE 1=1
  `;
  const params = [];

  if (opdIds) {
    params.push(opdIds);
    query += ` AND d.opd_id = ANY($${params.length}::uuid[])`;
  }

  if (sn) {
    params.push(sn);
    query += ` AND a.device_sn = $${params.length}`;
  }

  if (pin) {
    params.push(pin);
    query += ` AND a.user_pin = $${params.length}`;
  }

  if (startDate) {
    params.push(startDate);
    query += ` AND a.check_time >= $${params.length}`;
  }

  if (endDate) {
    params.push(endDate);
    query += ` AND a.check_time <= $${params.length}::timestamp + interval '1 day' - interval '1 second'`;
  }

  if (!startDate && !endDate) {
    if (year && month) {
      const y = parseInt(year);
      const m = parseInt(month);
      const start = `${y}-${String(m).padStart(2, '0')}-01`;
      
      let nextY = y;
      let nextM = m + 1;
      if (nextM > 12) {
        nextM = 1;
        nextY += 1;
      }
      const end = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
      
      params.push(start, end);
      query += ` AND a.check_time >= $${params.length - 1} AND a.check_time < $${params.length}`;
    } else if (year) {
      const y = parseInt(year);
      const start = `${y}-01-01`;
      const end = `${y + 1}-01-01`;
      
      params.push(start, end);
      query += ` AND a.check_time >= $${params.length - 1} AND a.check_time < $${params.length}`;
    } else if (month) {
      params.push(month);
      query += ` AND EXTRACT(MONTH FROM a.check_time) = $${params.length}`;
    }
  }

  if (search) {
    params.push(`%${search}%`);
    query += ` AND (p.name ILIKE $${params.length} OR a.user_pin ILIKE $${params.length})`;
  }

  query += ` ORDER BY a.check_time DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  params.push(limit, offset);

  const { rows } = await db.query(query, params);

  let countQuery = `
    SELECT COUNT(*) 
    FROM attendance_logs a
    LEFT JOIN pegawai p ON a.user_pin = p.pin
    LEFT JOIN devices d ON a.device_sn = d.sn
    WHERE 1=1
  `;
  const countParams = [];

  if (opdIds) {
    countParams.push(opdIds);
    countQuery += ` AND d.opd_id = ANY($${countParams.length}::uuid[])`;
  }

  if (sn) { countParams.push(sn); countQuery += ` AND a.device_sn = $${countParams.length}`; }
  if (pin) { countParams.push(pin); countQuery += ` AND a.user_pin = $${countParams.length}`; }

  if (startDate) {
    countParams.push(startDate);
    countQuery += ` AND a.check_time >= $${countParams.length}`;
  }
  if (endDate) {
    countParams.push(endDate);
    countQuery += ` AND a.check_time <= $${countParams.length}::timestamp + interval '1 day' - interval '1 second'`;
  }

  if (!startDate && !endDate) {
    if (year && month) {
      const y = parseInt(year);
      const m = parseInt(month);
      const start = `${y}-${String(m).padStart(2, '0')}-01`;
      
      let nextY = y;
      let nextM = m + 1;
      if (nextM > 12) {
        nextM = 1;
        nextY += 1;
      }
      const end = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
      
      countParams.push(start, end);
      countQuery += ` AND a.check_time >= $${countParams.length - 1} AND a.check_time < $${countParams.length}`;
    } else if (year) {
      const y = parseInt(year);
      const start = `${y}-01-01`;
      const end = `${y + 1}-01-01`;
      
      countParams.push(start, end);
      countQuery += ` AND a.check_time >= $${countParams.length - 1} AND a.check_time < $${countParams.length}`;
    } else if (month) {
      countParams.push(month);
      countQuery += ` AND EXTRACT(MONTH FROM a.check_time) = $${countParams.length}`;
    }
  }

  if (search) {
    countParams.push(`%${search}%`);
    countQuery += ` AND (p.name ILIKE $${countParams.length} OR a.user_pin ILIKE $${countParams.length})`;
  }

  const countRes = await db.query(countQuery, countParams);

  return {
    data: rows,
    total: parseInt(countRes.rows[0].count)
  };
};

// Get lightweight attendance logs feed for incremental pull-based sync (no photo join, no count)
const getAttendanceLogsForSync = async ({
  since,
  afterSn = null,
  afterPin = null,
  afterCheckTime = null,
  sn = null,
  limit = 500
}) => {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
  const params = [];
  const conditions = [
    'a.received_at IS NOT NULL',
    "a.received_at <= NOW() - INTERVAL '5 seconds'"
  ];

  const hasCursorTieBreaker = Boolean(afterSn && afterPin && afterCheckTime);
  if (hasCursorTieBreaker) {
    params.push(since, afterSn, afterPin, afterCheckTime);
    conditions.push(
      `(a.received_at, a.device_sn, a.user_pin, a.check_time) > ($1::timestamp, $2::varchar, $3::varchar, $4::timestamp)`
    );
  } else {
    params.push(since);
    conditions.push(`a.received_at >= $1::timestamp`);
  }

  if (sn) {
    params.push(sn);
    conditions.push(`a.device_sn = $${params.length}`);
  }

  // Ambil limit + 1 untuk menentukan has_more tanpa query COUNT(*)
  params.push(safeLimit + 1);
  const query = `
    SELECT
      a.device_sn,
      a.user_pin,
      TO_CHAR(a.check_time, 'YYYY-MM-DD HH24:MI:SS') AS check_time,
      a.status,
      a.verify_mode,
      TO_CHAR(a.received_at, 'YYYY-MM-DD HH24:MI:SS.US') AS received_at
    FROM attendance_logs a
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.received_at ASC, a.device_sn ASC, a.user_pin ASC, a.check_time ASC
    LIMIT $${params.length}
  `;

  const result = await db.query(query, params);
  const hasMore = result.rows.length > safeLimit;
  const rows = hasMore ? result.rows.slice(0, safeLimit) : result.rows;

  return {
    rows,
    hasMore
  };
};

// Get dashboard statistics (with optional OPD filter)
const getDashboardStats = async (opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query;
  let params = [];

  if (opdIds) {
    params = [opdIds];
    query = `
      SELECT
        (SELECT COUNT(*) FROM opds WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL) AS total_opd,
        (SELECT COUNT(*) FROM pegawai p WHERE p.deleted_at IS NULL AND p.opd_id = ANY($1::uuid[])) AS total_pegawai,
        (SELECT COUNT(DISTINCT pf.pegawai_pin) FROM pegawai_fingerprints pf JOIN pegawai p ON pf.pegawai_pin = p.pin WHERE p.deleted_at IS NULL AND p.opd_id = ANY($1::uuid[])) AS total_fingerprints,
        (SELECT COUNT(DISTINCT pf.pegawai_pin) FROM pegawai_faces pf JOIN pegawai p ON pf.pegawai_pin = p.pin WHERE p.deleted_at IS NULL AND p.opd_id = ANY($1::uuid[])) AS total_faces,
        (SELECT COUNT(*) FROM pegawai_device_mapping pdm JOIN pegawai p ON pdm.pegawai_pin = p.pin WHERE pdm.privilege > 0 AND pdm.deleted_at IS NULL AND p.opd_id = ANY($1::uuid[])) AS total_admins,
        (SELECT COUNT(*) FROM attendance_logs a JOIN devices d ON a.device_sn = d.sn WHERE a.check_time >= CURRENT_DATE AND d.opd_id = ANY($1::uuid[])) AS logs_today,
        (SELECT COUNT(*) FROM attendance_logs a JOIN devices d ON a.device_sn = d.sn WHERE a.check_time >= CURRENT_DATE - INTERVAL '7 days' AND d.opd_id = ANY($1::uuid[])) AS logs_weekly,
        (SELECT COUNT(*) FROM attendance_logs a JOIN devices d ON a.device_sn = d.sn WHERE a.check_time >= DATE_TRUNC('month', CURRENT_DATE) AND d.opd_id = ANY($1::uuid[])) AS logs_monthly
    `;
  } else {
    query = `
      SELECT
        (SELECT COUNT(*) FROM opds WHERE deleted_at IS NULL) AS total_opd,
        (SELECT COUNT(*) FROM pegawai WHERE deleted_at IS NULL) AS total_pegawai,
        (SELECT COUNT(DISTINCT pf.pegawai_pin) FROM pegawai_fingerprints pf JOIN pegawai p ON pf.pegawai_pin = p.pin WHERE p.deleted_at IS NULL) AS total_fingerprints,
        (SELECT COUNT(DISTINCT pf.pegawai_pin) FROM pegawai_faces pf JOIN pegawai p ON pf.pegawai_pin = p.pin WHERE p.deleted_at IS NULL) AS total_faces,
        (SELECT COUNT(*) FROM pegawai_device_mapping WHERE privilege > 0 AND deleted_at IS NULL) AS total_admins,
        (SELECT COUNT(*) FROM attendance_logs WHERE check_time >= CURRENT_DATE) AS logs_today,
        (SELECT COUNT(*) FROM attendance_logs WHERE check_time >= CURRENT_DATE - INTERVAL '7 days') AS logs_weekly,
        (SELECT COUNT(*) FROM attendance_logs WHERE check_time >= DATE_TRUNC('month', CURRENT_DATE)) AS logs_monthly
    `;
  }

  const result = await db.query(query, params);
  return result.rows[0];
};

// Get pegawai basic info for DATA USER command (includes device-specific privilege)
const getPegawaiBasicInfo = async (pin, deviceSN = null) => {
  if (deviceSN) {
    // Get privilege from specific device
    const query = `
      SELECT e.pin, e.name, edm.privilege, edm.password, e.timezone, e.group_no
      FROM pegawai e
      LEFT JOIN pegawai_device_mapping edm ON e.pin = edm.pegawai_pin AND edm.device_sn = $2
      WHERE e.pin = $1
    `;
    const result = await db.query(query, [pin, deviceSN]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      ...row,
      privilege_label: constants.PRIVILEGES_LEVELS[row.privilege] || 'Unknown'
    };
  }
  // Fallback: get basic info without device-specific privilege
  const query = `
    SELECT pin, name, 0 as privilege, timezone, group_no
    FROM pegawai
    WHERE pin = $1
  `;
  const result = await db.query(query, [pin]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    ...row,
    privilege_label: constants.PRIVILEGES_LEVELS[row.privilege] || 'Unknown'
  };
};

// Get a command by ID
const getCommandById = async (id) => {
  const query = `
    SELECT id, device_sn, command_type, command_params, status, created_at, executed_at
    FROM device_commands
    WHERE id = $1
  `;
  const result = await db.query(query, [id]);
  return result.rows[0] || null;
};

// Update command status and optional return code / response content
const updateCommandStatus = async (id, status, returnCode = null, responseContent = null) => {
  const query = `
    UPDATE device_commands
    SET status = $2,
        return_code = COALESCE($3, return_code),
        response_content = COALESCE($4, response_content),
        executed_at = NOW()
    WHERE id = $1
  `;
  return db.query(query, [id, status, returnCode, responseContent]);
};

// Get verified devices filtered by sn, opdId, or all (for CLI provisioning)
const getVerifiedDevices = async ({ sn = null, opdId = null } = {}) => {
  const conditions = ['d.verified = TRUE'];
  const params = [];

  if (sn) {
    params.push(sn);
    conditions.push(`d.sn = $${params.length}`);
  }
  if (opdId) {
    params.push(opdId);
    conditions.push(`d.opd_id = $${params.length}`);
  }

  const query = `
    SELECT d.sn, d.device_name, d.ip_address, d.opd_id, o.nama_opd
    FROM devices d
    LEFT JOIN opds o ON o.id = d.opd_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY o.nama_opd ASC NULLS LAST, d.device_name ASC NULLS LAST, d.sn ASC
  `;
  const result = await db.query(query, params);
  return result.rows;
};

// Get recent provisioning commands status for CLI monitoring
const getProvisioningCommandStatuses = async ({ sn = null, opdId = null, limit = 50 } = {}) => {
  const conditions = [`dc.command_type IN ('SET_OPTION', 'SHELL', 'DATA_USER', 'REBOOT')`];
  const params = [];

  if (sn) {
    params.push(sn);
    conditions.push(`dc.device_sn = $${params.length}`);
  }
  if (opdId) {
    params.push(opdId);
    conditions.push(`d.opd_id = $${params.length}`);
  }

  params.push(limit);
  const query = `
    SELECT dc.id, dc.device_sn, d.device_name, dc.command_type, dc.status,
           dc.return_code, dc.response_content, dc.created_at, dc.executed_at
    FROM device_commands dc
    LEFT JOIN devices d ON d.sn = dc.device_sn
    WHERE ${conditions.join(' AND ')}
    ORDER BY dc.id DESC
    LIMIT $${params.length}
  `;
  const result = await db.query(query, params);
  return result.rows;
};

// Soft delete pegawai device mapping
const softDeletePegawaiDeviceMapping = async (pin, deviceSN) => {
  const query = `
    UPDATE pegawai_device_mapping
    SET deleted_at = NOW(), updated_at = NOW()
    WHERE pegawai_pin = $1 AND device_sn = $2
  `;
  return db.query(query, [pin, deviceSN]);
};

// Hard delete fingerprints from specific device
const deletePegawaiFingerprints = async (pin, deviceSN) => {
  const query = `
    DELETE FROM pegawai_fingerprints
    WHERE pegawai_pin = $1 AND device_sn = $2
  `;
  return db.query(query, [pin, deviceSN]);
};

// Hard delete faces from specific device
const deletePegawaiFaces = async (pin, deviceSN) => {
  const query = `
    DELETE FROM pegawai_faces
    WHERE pegawai_pin = $1 AND device_sn = $2
  `;
  return db.query(query, [pin, deviceSN]);
};

// Count active mappings for a pegawai
const countActiveDeviceMappings = async (pin) => {
  const query = `
    SELECT COUNT(*)::integer as count
    FROM pegawai_device_mapping
    WHERE pegawai_pin = $1 AND deleted_at IS NULL
  `;
  const result = await db.query(query, [pin]);
  return result.rows[0].count;
};

// Soft delete pegawai master record
const softDeletePegawai = async (pin) => {
  const query = `
    UPDATE pegawai
    SET deleted_at = NOW(), updated_at = NOW()
    WHERE pin = $1
  `;
  return db.query(query, [pin]);
};

// Get pegawai profile for PDF export with OPD details and scoping
const getPegawaiProfileForExport = async (pin, opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query = `
    SELECT 
      p.pin, 
      p.name, 
      p.card, 
      p.group_no, 
      p.timezone, 
      p.verify_mode, 
      p.opd_id,
      o.nama_opd, 
      o.kdunker
    FROM pegawai p
    LEFT JOIN opds o ON p.opd_id = o.id
    WHERE p.pin = $1 AND p.deleted_at IS NULL
  `;
  const params = [pin];
  if (opdIds) {
    params.push(opdIds);
    query += ` AND (p.opd_id = ANY($2::uuid[]) OR EXISTS (
      SELECT 1 FROM pegawai_device_mapping pdm
      JOIN devices dv ON pdm.device_sn = dv.sn
      WHERE pdm.pegawai_pin = p.pin AND pdm.deleted_at IS NULL AND dv.opd_id = ANY($2::uuid[])
    ))`;
  }
  const result = await db.query(query, params);
  return result.rows[0] || null;
};

// Get monthly logs for pegawai for PDF export
const getMonthlyLogsForPegawai = async (pin, startDate, endDate, opdId = null) => {
  const opdIds = normalizeOpdFilter(opdId);
  let query = `
    SELECT 
      a.device_sn, 
      a.user_pin, 
      a.check_time, 
      a.status, 
      a.verify_mode, 
      d.device_name,
      d.opd_id as device_opd_id
    FROM attendance_logs a
    LEFT JOIN devices d ON a.device_sn = d.sn
    WHERE a.user_pin = $1 
      AND a.check_time >= $2 
      AND a.check_time < $3
  `;
  const params = [pin, startDate, endDate];
  if (opdIds) {
    params.push(opdIds);
    query += ` AND d.opd_id = ANY($4::uuid[])`;
  }
  query += ` ORDER BY a.check_time ASC`;
  const result = await db.query(query, params);
  return result.rows;
};

// =========================================================
// ATTENDANCE PHOTOS OPERATIONS
// =========================================================

const insertAttendancePhoto = async ({ sn, pin, photoTime, filePath, fileSize }) => {
  const query = `
    WITH inserted AS (
      INSERT INTO attendance_photos (device_sn, user_pin, photo_time, file_path, file_size)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (device_sn, user_pin, photo_time) DO UPDATE SET
        file_path = EXCLUDED.file_path,
        file_size = EXCLUDED.file_size
      RETURNING *
    )
    SELECT 
      i.*,
      p.name AS pegawai_name,
      d.device_name,
      d.opd_id,
      o.nama_opd
    FROM inserted i
    LEFT JOIN pegawai p ON p.pin = i.user_pin
    LEFT JOIN devices d ON d.sn = i.device_sn
    LEFT JOIN opds o ON o.id = d.opd_id
  `;
  const result = await db.query(query, [sn, pin, photoTime, filePath, fileSize]);
  return result.rows[0];
};

const getAttendancePhotoById = async (id) => {
  const query = `
    SELECT 
      ap.*,
      p.name AS pegawai_name,
      p.opd_id AS pegawai_opd_id,
      d.device_name,
      d.opd_id AS device_opd_id,
      o.nama_opd
    FROM attendance_photos ap
    LEFT JOIN pegawai p ON p.pin = ap.user_pin
    LEFT JOIN devices d ON d.sn = ap.device_sn
    LEFT JOIN opds o ON o.id = d.opd_id
    WHERE ap.id = $1
  `;
  const result = await db.query(query, [id]);
  return result.rows[0] || null;
};

const getRecentAttendancePhotos = async ({ limit = 8, opdId = null, sn = null } = {}) => {
  const opdIds = normalizeOpdFilter(opdId);
  const params = [];
  const whereClauses = ['1=1'];

  if (opdIds) {
    params.push(opdIds);
    whereClauses.push(`d.opd_id = ANY($${params.length}::uuid[])`);
  }

  if (sn) {
    params.push(sn);
    whereClauses.push(`ap.device_sn = $${params.length}`);
  }

  params.push(limit);
  const query = `
    SELECT 
      ap.id,
      ap.device_sn AS sn,
      ap.user_pin AS pin,
      ap.photo_time,
      ap.file_size,
      ap.created_at,
      p.name AS pegawai_name,
      COALESCE(d.device_name, d.name, ap.device_sn) AS device_name,
      d.opd_id,
      o.nama_opd
    FROM attendance_photos ap
    LEFT JOIN devices d ON d.sn = ap.device_sn
    LEFT JOIN pegawai p ON p.pin = ap.user_pin
    LEFT JOIN opds o ON o.id = d.opd_id
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY ap.photo_time DESC, ap.id DESC
    LIMIT $${params.length}
  `;
  const result = await db.query(query, params);
  return result.rows;
};

// =========================================================
// BROADCAST MESSAGES (PUBLIC SMS TAG=253) OPERATIONS
// =========================================================

const getTargetDevicesForBroadcast = async ({ opdId = null, deviceSn = null } = {}) => {
  const opdIds = normalizeOpdFilter(opdId);
  const params = [];
  const whereClauses = ['verified = TRUE'];

  if (deviceSn) {
    params.push(deviceSn);
    whereClauses.push(`sn = $${params.length}`);
  }

  if (opdIds) {
    params.push(opdIds);
    whereClauses.push(`opd_id = ANY($${params.length}::uuid[])`);
  }

  const query = `
    SELECT sn, name, device_name, opd_id, timezone
    FROM devices
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY device_name ASC NULLS LAST, sn ASC
  `;
  const result = await db.query(query, params);
  return result.rows;
};

const createBroadcastMessage = async ({
  opdId = null,
  deviceSn = null,
  message,
  tag = 253,
  startTime = null,
  durationMinutes = 0,
  createdBy = null
}) => {
  const query = `
    INSERT INTO device_broadcast_messages (
      opd_id, device_sn, message, tag, start_time, duration_minutes, is_active, created_by
    )
    VALUES ($1, $2, $3, $4, COALESCE($5, NOW()), $6, TRUE, $7)
    RETURNING *
  `;
  const result = await db.query(query, [
    opdId || null,
    deviceSn || null,
    message,
    tag,
    startTime || null,
    durationMinutes,
    createdBy || null
  ]);
  return result.rows[0];
};

const listBroadcastMessages = async ({ opdId = null, activeOnly = false, limit = 50, offset = 0 } = {}) => {
  const opdIds = normalizeOpdFilter(opdId);
  const params = [];
  const whereClauses = ['1=1'];

  if (opdIds) {
    params.push(opdIds);
    whereClauses.push(`(bm.opd_id = ANY($${params.length}::uuid[]) OR d.opd_id = ANY($${params.length}::uuid[]))`);
  }

  if (activeOnly) {
    whereClauses.push(`bm.is_active = TRUE`);
  }

  const countQuery = `
    SELECT COUNT(*)::integer AS count
    FROM device_broadcast_messages bm
    LEFT JOIN devices d ON d.sn = bm.device_sn
    WHERE ${whereClauses.join(' AND ')}
  `;
  const countRes = await db.query(countQuery, params);
  const total = countRes.rows[0]?.count || 0;

  const dataParams = [...params, limit, offset];
  const query = `
    SELECT 
      bm.*,
      o.nama_opd,
      COALESCE(d.device_name, d.name) AS device_name,
      u.name AS created_by_name,
      COALESCE(cmd_stats.total_targets, 0)::integer AS total_targets,
      COALESCE(cmd_stats.delivered_count, 0)::integer AS delivered_count,
      COALESCE(cmd_stats.success_count, 0)::integer AS success_count,
      COALESCE(cmd_stats.pending_count, 0)::integer AS pending_count,
      COALESCE(cmd_stats.failed_count, 0)::integer AS failed_count
    FROM device_broadcast_messages bm
    LEFT JOIN opds o ON o.id = bm.opd_id
    LEFT JOIN devices d ON d.sn = bm.device_sn
    LEFT JOIN users u ON u.id = bm.created_by
    LEFT JOIN LATERAL (
      SELECT 
        COUNT(*) AS total_targets,
        COUNT(*) FILTER (WHERE dc.status IN ('executed', 'success')) AS delivered_count,
        COUNT(*) FILTER (WHERE dc.status = 'success') AS success_count,
        COUNT(*) FILTER (WHERE dc.status = 'pending') AS pending_count,
        COUNT(*) FILTER (WHERE dc.status = 'failed') AS failed_count
      FROM device_commands dc
      WHERE dc.command_type = 'DATA_SMS'
        AND (dc.command_params->>'uid') = bm.id::text
    ) cmd_stats ON TRUE
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY bm.created_at DESC
    LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
  `;
  const result = await db.query(query, dataParams);
  return {
    rows: result.rows,
    total
  };
};

const getBroadcastMessageById = async (id) => {
  const query = `
    SELECT bm.*, d.opd_id AS device_opd_id
    FROM device_broadcast_messages bm
    LEFT JOIN devices d ON d.sn = bm.device_sn
    WHERE bm.id = $1
  `;
  const result = await db.query(query, [id]);
  return result.rows[0] || null;
};

const deactivateBroadcastMessage = async (id) => {
  const query = `
    UPDATE device_broadcast_messages
    SET is_active = FALSE, updated_at = NOW()
    WHERE id = $1
    RETURNING *
  `;
  const result = await db.query(query, [id]);
  return result.rows[0] || null;
};

// Get all verified device serial numbers
const getVerifiedDeviceSns = async () => {
  const result = await db.query('SELECT sn FROM devices WHERE verified = TRUE ORDER BY sn ASC');
  return result.rows.map((r) => r.sn);
};

// Check if a device already has a pending command of a given type
const hasPendingCommand = async (sn, commandType) => {
  const result = await db.query(
    `SELECT 1 FROM device_commands WHERE device_sn = $1 AND command_type = $2 AND status = 'pending' LIMIT 1`,
    [sn, commandType]
  );
  return result.rows.length > 0;
};

// Get latest ATTLOG Stamp reported by a device
const getDeviceAttlogStamp = async (sn) => {
  const result = await db.query('SELECT last_attlog_stamp FROM devices WHERE sn = $1', [sn]);
  const raw = result.rows[0]?.last_attlog_stamp;
  return raw !== undefined && raw !== null ? Number(raw) : null;
};

// Update latest ATTLOG Stamp reported by a device (monotonic non-decreasing)
const updateDeviceAttlogStamp = async (sn, stamp) => {
  return db.query(
    `UPDATE devices SET last_attlog_stamp = GREATEST(COALESCE(last_attlog_stamp, 0), $2) WHERE sn = $1`,
    [sn, stamp]
  );
};

// Ensure pegawai exists and update name when provided without overwriting card/group/timezone/verify_mode
const ensurePegawaiBasicInfo = async (pin, name = '') => {
  const normalizedPin = String(pin).trim();
  const normalizedName = name !== undefined && name !== null ? String(name).trim() : '';
  const effectiveName = normalizedName || normalizedPin;
  const query = `
    INSERT INTO pegawai (pin, name, updated_at, deleted_at)
    VALUES ($1, $2, NOW(), NULL)
    ON CONFLICT (pin) DO UPDATE SET
      name = CASE
        WHEN EXCLUDED.name IS NOT NULL AND EXCLUDED.name != '' AND EXCLUDED.name != EXCLUDED.pin THEN EXCLUDED.name
        ELSE pegawai.name
      END,
      updated_at = NOW(),
      deleted_at = NULL
    RETURNING pin
  `;
  return db.query(query, [normalizedPin, effectiveName]);
};

module.exports = {
  normalizeOpdFilter,
  upsertDevice,
  updateDeviceInfo,
  insertAttendanceLogs,
  getDeviceVerificationStatus,
  getDeviceInfo,
  getDeviceOpdId,
  getVerifiedDeviceSns,
  hasPendingCommand,
  getDeviceAttlogStamp,
  updateDeviceAttlogStamp,
  ensurePegawaiBasicInfo,
  getInitialSyncStatus,
  markInitialSyncCompleted,
  resetInitialSync,
  verifyDevice,
  unverifyDevice,
  updateDeviceName,
  updateDeviceDetails,
  getAllDevices,
  getOfflineDevices,
  getPublicDevicesStatus,
  insertCommand,
  claimNextPendingCommand,
  getNextPendingCommand,
  markCommandExecuted,
  getAllPendingCommands,
  getDeviceCommands,
  getPendingCommandsCount,
  upsertPegawai,
  upsertPegawaiDeviceMapping,
  ensurePegawaiDeviceMapping,
  upsertFingerprint,
  upsertFace,
  getPegawaiWithFingerprints,
  getPegawaiByDevice,
  getPegawaiFingerprints,
  getPegawaiFaces,
  getPegawaiBasicInfo,
  listPegawai,
  searchPegawaiByName,
  getAttendanceLogs,
  getAttendanceLogsForSync,
  getDashboardStats,
  getCommandById,
  updateCommandStatus,
  getVerifiedDevices,
  getProvisioningCommandStatuses,
  softDeletePegawaiDeviceMapping,
  deletePegawaiFingerprints,
  deletePegawaiFaces,
  countActiveDeviceMappings,
  softDeletePegawai,
  getPegawaiProfileForExport,
  getMonthlyLogsForPegawai,
  insertAttendancePhoto,
  getAttendancePhotoById,
  getRecentAttendancePhotos,
  getTargetDevicesForBroadcast,
  createBroadcastMessage,
  listBroadcastMessages,
  getBroadcastMessageById,
  deactivateBroadcastMessage,
};
