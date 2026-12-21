'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const queries = require('../src/db/queries');
const syncAuth = require('../src/middleware/syncAuth');
const syncController = require('../src/controllers/syncController');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('syncAuth returns 500 when SYNC_API_KEY is not configured', () => {
  const orig = process.env.SYNC_API_KEY;
  delete process.env.SYNC_API_KEY;
  try {
    const req = { headers: { 'x-api-key': 'anything' }, ip: '127.0.0.1', originalUrl: '/api/sync/attendance-logs' };
    const res = createMockRes();
    let nextCalled = false;

    syncAuth(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
  } finally {
    if (orig !== undefined) process.env.SYNC_API_KEY = orig;
  }
});

test('syncAuth rejects missing or wrong key with 401', () => {
  const orig = process.env.SYNC_API_KEY;
  process.env.SYNC_API_KEY = 'super-secret-sync-key-1234567890';
  try {
    for (const headers of [{}, { 'x-api-key': 'wrong-key' }, { authorization: 'Bearer wrong-key' }]) {
      const req = { headers, ip: '127.0.0.1', originalUrl: '/api/sync/attendance-logs' };
      const res = createMockRes();
      let nextCalled = false;

      syncAuth(req, res, () => { nextCalled = true; });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.success, false);
    }
  } finally {
    if (orig === undefined) delete process.env.SYNC_API_KEY;
    else process.env.SYNC_API_KEY = orig;
  }
});

test('syncAuth accepts valid key via x-api-key and Bearer header', () => {
  const orig = process.env.SYNC_API_KEY;
  process.env.SYNC_API_KEY = 'super-secret-sync-key-1234567890';
  try {
    for (const headers of [
      { 'x-api-key': 'super-secret-sync-key-1234567890' },
      { authorization: 'Bearer super-secret-sync-key-1234567890' },
    ]) {
      const req = { headers, ip: '127.0.0.1', originalUrl: '/api/sync/attendance-logs' };
      const res = createMockRes();
      let nextCalled = false;

      syncAuth(req, res, () => { nextCalled = true; });

      assert.equal(nextCalled, true);
      assert.equal(res.statusCode, 200);
    }
  } finally {
    if (orig === undefined) delete process.env.SYNC_API_KEY;
    else process.env.SYNC_API_KEY = orig;
  }
});

test('syncController validates limit, since, and partial tie-breaker params', async () => {
  const cases = [
    { limit: '0' },
    { limit: '5000' },
    { limit: 'abc' },
    { since: 'invalid-date' },
    { since: '2026-12-21 00:00:00', after_sn: 'SN1' },
    { since: '2026-12-21 00:00:00', after_sn: 'SN1', after_pin: '1999', after_check_time: 'bad' },
  ];

  for (const query of cases) {
    const req = { query, ip: '127.0.0.1' };
    const res = createMockRes();
    await syncController.getAttendanceLogs(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  }
});

test('syncController returns logs, has_more, and next_cursor', async () => {
  const origFn = queries.getAttendanceLogsForSync;
  const mockRows = [
    {
      device_sn: 'SN001',
      user_pin: '199905292021081001',
      check_time: '2026-12-21 07:15:00',
      status: 0,
      verify_mode: 1,
      received_at: '2026-12-21 07:15:10.123456',
    },
    {
      device_sn: 'SN002',
      user_pin: '199905292021081002',
      check_time: '2026-12-21 07:16:00',
      status: 0,
      verify_mode: 1,
      received_at: '2026-12-21 07:16:10.654321',
    },
  ];
  let capturedArgs = null;
  queries.getAttendanceLogsForSync = async (args) => {
    capturedArgs = args;
    return { rows: mockRows, hasMore: true };
  };

  try {
    const req = {
      query: {
        since: '2026-12-21 00:00:00',
        after_sn: 'SN000',
        after_pin: '199905292021081000',
        after_check_time: '2026-12-21 00:00:00',
        limit: '2',
      },
      ip: '127.0.0.1',
    };
    const res = createMockRes();

    await syncController.getAttendanceLogs(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.count, 2);
    assert.equal(res.body.has_more, true);
    assert.deepEqual(res.body.next_cursor, {
      received_at: '2026-12-21 07:16:10.654321',
      device_sn: 'SN002',
      user_pin: '199905292021081002',
      check_time: '2026-12-21 07:16:00',
    });
    assert.equal(capturedArgs.limit, 2);
    assert.equal(capturedArgs.afterSn, 'SN000');
  } finally {
    queries.getAttendanceLogsForSync = origFn;
  }
});

test('syncController returns empty payload when no new logs exist', async () => {
  const origFn = queries.getAttendanceLogsForSync;
  queries.getAttendanceLogsForSync = async () => ({ rows: [], hasMore: false });

  try {
    const req = { query: { since: '2026-12-21 00:00:00' }, ip: '127.0.0.1' };
    const res = createMockRes();

    await syncController.getAttendanceLogs(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.count, 0);
    assert.equal(res.body.has_more, false);
    assert.equal(res.body.next_cursor, null);
    assert.deepEqual(res.body.logs, []);
  } finally {
    queries.getAttendanceLogsForSync = origFn;
  }
});
