CREATE TABLE "fleet"."people" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"shift" text NOT NULL,
	"hall" text
);
--> statement-breakpoint
DROP INDEX "fleet"."tasks_one_per_forklift";--> statement-breakpoint
ALTER TABLE "fleet"."forklifts" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "fleet"."forklifts" ADD COLUMN "hall" text DEFAULT 'D' NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet"."forklifts" ADD COLUMN "person_id" text;--> statement-breakpoint
ALTER TABLE "fleet"."tasks" ADD COLUMN "trip" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD COLUMN "area" text;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "units_per_case" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "min_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "allergens" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory"."skus" ADD COLUMN "odour" text;--> statement-breakpoint
ALTER TABLE "shipments"."shipments" ADD COLUMN "hall" text;--> statement-breakpoint
ALTER TABLE "sites"."sites" ADD COLUMN "layout" jsonb;--> statement-breakpoint
ALTER TABLE "sites"."sites" ADD COLUMN "layout_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_one_per_fork" ON "fleet"."tasks" USING btree ("forklift_id","trip") WHERE "fleet"."tasks"."status" = 'assigned';