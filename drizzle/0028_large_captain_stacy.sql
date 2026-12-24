CREATE TABLE "offboarded_attestations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"business_name" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"document_ref" text NOT NULL,
	"list_description" text NOT NULL,
	"offboarded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "offboarded_opt_outs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"business_name" text NOT NULL,
	"location_id" uuid NOT NULL,
	"channel" "channel" NOT NULL,
	"address" text NOT NULL,
	"source" text NOT NULL,
	"opted_out_at" timestamp with time zone NOT NULL,
	"offboarded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "offboarded_attestations_offboarded_at_index" ON "offboarded_attestations" USING btree ("offboarded_at");--> statement-breakpoint
CREATE INDEX "offboarded_opt_outs_offboarded_at_index" ON "offboarded_opt_outs" USING btree ("offboarded_at");