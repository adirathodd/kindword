CREATE TABLE "customer_data_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"requested_on" date NOT NULL,
	"requested_by" text NOT NULL,
	"exported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "requested_by_plain_text" CHECK (char_length("customer_data_exports"."requested_by") between 1 and 200 and "customer_data_exports"."requested_by" = btrim("customer_data_exports"."requested_by") and "customer_data_exports"."requested_by" !~ '[[:cntrl:]]')
);
--> statement-breakpoint
ALTER TABLE "customer_data_exports" ADD CONSTRAINT "customer_data_exports_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_data_exports_business_id_index" ON "customer_data_exports" USING btree ("business_id");