CREATE TABLE "consent_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"business_name" text NOT NULL,
	"normalized_phone" text NOT NULL,
	"consent_method" "consent_method" NOT NULL,
	"consent_wording_version" text NOT NULL,
	"consent_at" timestamp with time zone NOT NULL,
	"evidence_ref" text NOT NULL,
	"source" "visit_source" NOT NULL,
	"first_text_at" timestamp with time zone NOT NULL,
	"last_text_at" timestamp with time zone NOT NULL,
	CONSTRAINT "consent_evidence_location_phone_consent" UNIQUE("location_id","normalized_phone","consent_at"),
	CONSTRAINT "consent_evidence_phone_e164" CHECK ("consent_evidence"."normalized_phone" ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$')
);
--> statement-breakpoint
CREATE INDEX "consent_evidence_last_text_at_index" ON "consent_evidence" USING btree ("last_text_at");