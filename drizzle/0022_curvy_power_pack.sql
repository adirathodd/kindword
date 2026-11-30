ALTER TABLE "owner_sessions" ADD COLUMN "opened_from_account" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill (audit A-78-1): mark the existing sessions that were opened from /account (openInbox). openInbox writes
-- token_expires_at = now and session_expires_at = now + 30 days (720 hours) in one insert, so the gap is exactly 720
-- hours. An emailed link is redeemed before its token expires, so its gap is always shorter, and an unused link has
-- no session_expires_at. Emailed-link sessions for the login's own business (account_id set) therefore stay false.
UPDATE "owner_sessions" SET "opened_from_account" = true
WHERE "account_id" IS NOT NULL AND "session_expires_at" = "token_expires_at" + interval '720 hours';
