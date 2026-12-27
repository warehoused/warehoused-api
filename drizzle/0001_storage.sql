CREATE SCHEMA "receiving";
--> statement-breakpoint
CREATE SCHEMA "storage";
--> statement-breakpoint
CREATE TABLE "inventory"."ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamptz NOT NULL,
	"site_id" text NOT NULL,
	"pallet_id" text NOT NULL,
	"sku_id" text NOT NULL,
	"lot" text NOT NULL,
	"kind" text NOT NULL,
	"from" text NOT NULL,
	"to" text NOT NULL,
	"units" integer NOT NULL,
	"pallet_delta" integer DEFAULT 0 NOT NULL,
	"unit_delta" integer DEFAULT 0 NOT NULL,
	"reason" text NOT NULL,
	"actor" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receiving"."receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"shipment_id" text NOT NULL,
	"truck_id" text NOT NULL,
	"supplier" text NOT NULL,
	"status" text DEFAULT 'expected' NOT NULL,
	"lines" jsonb NOT NULL,
	"open_issues" integer DEFAULT 0 NOT NULL,
	"created_at" timestamptz NOT NULL,
	"arrived_at" timestamptz,
	"checked_at" timestamptz,
	"closed_at" timestamptz,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "receipts_shipment_id_unique" UNIQUE("shipment_id")
);
--> statement-breakpoint
CREATE TABLE "storage"."aisles" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"letter" text NOT NULL,
	"area" text NOT NULL,
	"speed" text NOT NULL,
	"levels" integer NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "storage"."places" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"kind" text NOT NULL,
	"aisle" text,
	"level" integer,
	"status" text DEFAULT 'free' NOT NULL,
	"pallet_id" text,
	"sku_id" text,
	"since" timestamptz,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fleet"."tasks" ALTER COLUMN "to" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet"."forklifts" ADD COLUMN "kind" text DEFAULT 'forklift' NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet"."tasks" ADD COLUMN "units" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet"."tasks" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "place_id" text;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "bound_for" text;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "area" text DEFAULT 'dry' NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "speed" text DEFAULT 'medium' NOT NULL;--> statement-breakpoint
CREATE INDEX "ledger_day" ON "inventory"."ledger" USING btree ("site_id","at");--> statement-breakpoint
CREATE INDEX "ledger_pallet" ON "inventory"."ledger" USING btree ("pallet_id");--> statement-breakpoint
CREATE INDEX "receipts_open" ON "receiving"."receipts" USING btree ("status","open_issues");--> statement-breakpoint
CREATE INDEX "places_free" ON "storage"."places" USING btree ("site_id","kind","status");--> statement-breakpoint
CREATE INDEX "places_pallet" ON "storage"."places" USING btree ("pallet_id");--> statement-breakpoint
CREATE UNIQUE INDEX "places_one_per_pallet" ON "storage"."places" USING btree ("pallet_id") WHERE "storage"."places"."status" = 'occupied';