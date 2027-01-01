-- Watermark-scan index for the GET-response cache invalidation worker:
-- committed OutboxEvent rows are replayed in (createdAt, id) order.
CREATE INDEX IF NOT EXISTS "OutboxEvent_createdAt_id_idx" ON "OutboxEvent" ("createdAt", "id");
