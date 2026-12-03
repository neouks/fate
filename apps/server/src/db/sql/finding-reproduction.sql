ALTER TABLE findings ADD COLUMN IF NOT EXISTS reproduction JSONB;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS report_sections JSONB;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS report_revision BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS finding_step_images (
 id UUID PRIMARY KEY, finding_id BIGINT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
 step_id TEXT, blob_hash TEXT NOT NULL REFERENCES evidence_blobs(hash), mime TEXT NOT NULL,
 caption TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finding_step_images_owner ON finding_step_images(finding_id,position,id);
CREATE TABLE IF NOT EXISTS finding_report_jobs (
 id BIGSERIAL PRIMARY KEY, finding_id BIGINT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
 conversation_id BIGINT REFERENCES conversations(id), run_id BIGINT,
 evidence_version BIGINT NOT NULL, report_revision BIGINT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS finding_report_job_run ON finding_report_jobs(finding_id,run_id);

-- A report run succeeds only when its own save transaction records a receipt.
-- NULL keeps historical jobs distinguishable from runs created after this change.
ALTER TABLE finding_report_jobs ADD COLUMN IF NOT EXISTS receipt_required BOOLEAN;
ALTER TABLE finding_report_jobs ALTER COLUMN receipt_required SET DEFAULT true;
ALTER TABLE finding_report_jobs ADD COLUMN IF NOT EXISTS saved_report_revision BIGINT;
ALTER TABLE finding_report_jobs ADD COLUMN IF NOT EXISTS saved_evidence_version BIGINT;
