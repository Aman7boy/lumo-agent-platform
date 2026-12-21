-- Job progress tracking and cancellation support
-- Adds progress tracking, cancellation, and enhanced error handling to the jobs table

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS progress jsonb NOT NULL DEFAULT '{"step": 0, "message": "queued"}'::jsonb;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completed_steps integer NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS total_steps integer NOT NULL DEFAULT 0;

-- Index for tracking cancelled jobs
CREATE INDEX IF NOT EXISTS jobs_cancelled_idx ON jobs (cancelled_at) WHERE cancelled_at IS NOT NULL;

-- Progress queries use the job id directly; GIN index on jsonb omitted for pglite compatibility