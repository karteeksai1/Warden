ALTER TABLE "approvals" ADD COLUMN "requester_agent_id" uuid REFERENCES "agents"("id");
