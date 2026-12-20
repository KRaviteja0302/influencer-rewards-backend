-- Messages from Help & support get their own table, so the admin panel can list and answer them.
CREATE TYPE "SupportTicketStatus" AS ENUM ('OPEN', 'DONE');

CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "subject" VARCHAR(150) NOT NULL,
    "message" TEXT NOT NULL,
    "status" "SupportTicketStatus" NOT NULL DEFAULT 'OPEN',
    "reply" TEXT,
    "replied_at" TIMESTAMP(3),
    "handled_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "support_tickets_status_created_at_idx" ON "support_tickets"("status", "created_at");
CREATE INDEX "support_tickets_user_id_created_at_idx" ON "support_tickets"("user_id", "created_at");
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Messages sent before this were saved only in the audit log.
INSERT INTO "support_tickets" ("id", "user_id", "subject", "message", "created_at", "updated_at")
SELECT a."id", u."id", LEFT(a."after"->>'subject', 150), a."after"->>'message', a."created_at", a."created_at"
FROM "audit_logs" a
JOIN "users" u ON u."id"::text = a."entity_id"
WHERE a."action" = 'SUPPORT_TICKET_CREATED'
  AND a."after"->>'subject' IS NOT NULL
  AND a."after"->>'message' IS NOT NULL;
