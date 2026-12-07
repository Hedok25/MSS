-- 014_schedules_last_error.sql
-- Tasks 1 + 2: persist the outcome of every job run onto the owning schedule
-- row, so the admin panel can show "last run" + a result badge (✅/❌) and the
-- error message when a cron job crashes.
--
-- QueueService.complete() now writes last_run_at / last_status ('DONE' or
-- 'FAILED') / last_error for every job whose task_name matches a schedule
-- (cron-triggered runs AND "Run now"). Transient retries (status='PENDING') do
-- NOT flip the schedule to FAILED — only the final exhausted failure does.
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS last_error TEXT;
