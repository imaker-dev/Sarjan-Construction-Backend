-- Required by Sarjan ERP exclusion constraints:
--   20261118140000_leave_request_no_overlap_exclusion
--   20270203000000_safety_daily_records
--   20270225000000_machine_booking_m1
-- Note: gen_random_uuid() is built into PostgreSQL 13+ (no pgcrypto needed).
CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;
