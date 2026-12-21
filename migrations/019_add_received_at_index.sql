-- Migration: Add index on received_at for incremental sync feed
-- Description: Mempercepat query keyset pagination berbasis received_at untuk pull-based sync ke Spot

CREATE INDEX IF NOT EXISTS idx_attendance_logs_received_cursor
  ON attendance_logs (received_at ASC, device_sn ASC, user_pin ASC, check_time ASC)
  WHERE received_at IS NOT NULL;
