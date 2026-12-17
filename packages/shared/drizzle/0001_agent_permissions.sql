ALTER TABLE "agents" ADD COLUMN "role" text DEFAULT 'agent' NOT NULL;
ALTER TABLE "agents" ADD COLUMN "allowed_tools" jsonb DEFAULT '[]'::jsonb NOT NULL;
