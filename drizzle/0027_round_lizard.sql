CREATE TABLE "customer_data_deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"requested_on" date NOT NULL,
	"requested_by" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_requested_by_plain_text" CHECK (char_length("customer_data_deletions"."requested_by") between 1 and 200 and "customer_data_deletions"."requested_by" = btrim("customer_data_deletions"."requested_by") and "customer_data_deletions"."requested_by" !~ '[[:cntrl:]]')
);
--> statement-breakpoint
ALTER TABLE "customer_data_deletions" ADD CONSTRAINT "customer_data_deletions_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_data_deletions_business_id_index" ON "customer_data_deletions" USING btree ("business_id");