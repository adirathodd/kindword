CREATE TABLE "account_businesses" (
	"account_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"nickname" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_businesses_account_id_business_id_pk" PRIMARY KEY("account_id","business_id"),
	CONSTRAINT "nickname_plain_text" CHECK ("account_businesses"."nickname" is null or (char_length("account_businesses"."nickname") between 1 and 40 and "account_businesses"."nickname" = btrim("account_businesses"."nickname") and "account_businesses"."nickname" !~ '[[:cntrl:]]'))
);
--> statement-breakpoint
ALTER TABLE "account_businesses" ADD CONSTRAINT "account_businesses_account_id_owner_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."owner_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_businesses" ADD CONSTRAINT "account_businesses_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_businesses_business_id_index" ON "account_businesses" USING btree ("business_id");--> statement-breakpoint
-- FR-25 backfill: every existing login is linked to its own business, with no nickname.
INSERT INTO "account_businesses" ("account_id", "business_id") SELECT "id", "business_id" FROM "owner_accounts" ON CONFLICT DO NOTHING;
