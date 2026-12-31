CREATE SCHEMA "control";
--> statement-breakpoint
CREATE SEQUENCE "control"."count_number" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1001 CACHE 1;--> statement-breakpoint
CREATE TABLE "control"."counts" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"place_id" text NOT NULL,
	"pallet_id" text NOT NULL,
	"sku_id" text NOT NULL,
	"sku" text NOT NULL,
	"units_per_pallet" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'counting' NOT NULL,
	"expected" integer,
	"counted" integer,
	"outcome" text,
	"opened_at" timestamptz NOT NULL,
	"closed_at" timestamptz,
	"actor" text,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fleet"."tasks" ADD COLUMN "stops" jsonb;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "expires_at" timestamptz;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "counted_at" timestamptz;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "counting" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "promised" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "hold" jsonb;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "contents" jsonb;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "shelf_days" integer;--> statement-breakpoint
ALTER TABLE "storage"."aisles" ADD COLUMN "picks" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "storage"."places" ADD COLUMN "expires_at" timestamptz;--> statement-breakpoint
ALTER TABLE "storage"."places" ADD COLUMN "counted_at" timestamptz;--> statement-breakpoint
ALTER TABLE "storage"."places" ADD COLUMN "face" text;--> statement-breakpoint
CREATE INDEX "counts_site" ON "control"."counts" USING btree ("site_id","opened_at");--> statement-breakpoint
CREATE UNIQUE INDEX "counts_one_open_per_pallet" ON "control"."counts" USING btree ("pallet_id") WHERE "control"."counts"."status" <> 'done';