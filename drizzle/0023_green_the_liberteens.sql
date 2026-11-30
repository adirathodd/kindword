ALTER TABLE "account_businesses" ADD COLUMN "authorization_ref" text;--> statement-breakpoint
ALTER TABLE "account_businesses" ADD CONSTRAINT "authorization_ref_plain_text" CHECK ("account_businesses"."authorization_ref" is null or (char_length("account_businesses"."authorization_ref") between 1 and 200 and "account_businesses"."authorization_ref" = btrim("account_businesses"."authorization_ref") and "account_businesses"."authorization_ref" !~ '[[:cntrl:]]'));--> statement-breakpoint
-- D-18: linking a further business to a login needs an authorization reference stored with the link; only the
-- login's own sign-up business (owner_accounts.business_id) may have none. The rule spans two tables, so a trigger
-- enforces it (drizzle-kit does not track triggers, so it lives here). It is an AFTER trigger so that it sees only
-- rows actually written: an INSERT ... ON CONFLICT DO UPDATE SET nickname (setNickname) that takes the update path
-- does not fire it, and nor does an update that changes only the nickname, so code deployed before this migration
-- keeps working. Existing rows (the 0021 backfill and sign-up rows, all the login's own business) are not re-checked.
CREATE FUNCTION "account_businesses_authorization_ref"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.authorization_ref IS NULL AND NOT EXISTS (
		SELECT 1 FROM owner_accounts WHERE id = NEW.account_id AND business_id = NEW.business_id
	) THEN
		RAISE EXCEPTION 'account_businesses: linking a further business needs an authorization reference'
			USING ERRCODE = 'check_violation', CONSTRAINT = 'account_businesses_authorization_ref';
	END IF;
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "account_businesses_authorization_ref"
	AFTER INSERT OR UPDATE OF "authorization_ref", "account_id", "business_id" ON "account_businesses"
	FOR EACH ROW EXECUTE FUNCTION "account_businesses_authorization_ref"();
