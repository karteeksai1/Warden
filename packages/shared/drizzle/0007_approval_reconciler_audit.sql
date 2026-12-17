ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "reconciled_by" text;
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "reconciled_at" timestamp with time zone;
