CREATE SCHEMA "platform";
--> statement-breakpoint
CREATE SCHEMA "alerts";
--> statement-breakpoint
CREATE SCHEMA "device";
--> statement-breakpoint
CREATE SCHEMA "fleet";
--> statement-breakpoint
CREATE SCHEMA "identity";
--> statement-breakpoint
CREATE SCHEMA "inventory";
--> statement-breakpoint
CREATE SCHEMA "shipments";
--> statement-breakpoint
CREATE SCHEMA "sites";
--> statement-breakpoint
CREATE SCHEMA "yard";
--> statement-breakpoint
CREATE SEQUENCE "inventory"."pallet_number" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 100000 CACHE 1;--> statement-breakpoint
CREATE SEQUENCE "shipments"."shipment_number" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 80100 CACHE 1;--> statement-breakpoint
CREATE TABLE "platform"."audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamptz NOT NULL,
	"actor" text NOT NULL,
	"role" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"site_id" text,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform"."idempotency" (
	"key" text NOT NULL,
	"user_id" text NOT NULL,
	"request" text NOT NULL,
	"response" jsonb,
	"at" timestamptz NOT NULL,
	CONSTRAINT "idempotency_user_id_key_pk" PRIMARY KEY("user_id","key")
);
--> statement-breakpoint
CREATE TABLE "platform"."outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"correlation_id" text,
	"done" boolean DEFAULT false NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "platform"."processed_events" (
	"handler" text NOT NULL,
	"event_id" integer NOT NULL,
	CONSTRAINT "processed_events_handler_event_id_pk" PRIMARY KEY("handler","event_id")
);
--> statement-breakpoint
CREATE TABLE "alerts"."alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"cause" text NOT NULL,
	"site_id" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"detail" text NOT NULL,
	"entity" jsonb NOT NULL,
	"opened_at" timestamptz NOT NULL,
	"acked_at" timestamptz,
	"resolved_at" timestamptz,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device"."commands" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"body" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device"."telemetry_cursors" (
	"key_id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device"."event_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"rejected" text,
	"at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device"."state" (
	"id" text PRIMARY KEY NOT NULL,
	"clock" timestamptz NOT NULL,
	"speed" double precision NOT NULL,
	"paused" boolean NOT NULL,
	"positions" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet"."forklifts" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"model" text NOT NULL,
	"operator" text NOT NULL,
	"slot" integer NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"recall_next" boolean DEFAULT false NOT NULL,
	"task_id" text,
	"dock_id" text,
	"moves_today" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet"."tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" integer GENERATED ALWAYS AS IDENTITY (sequence name "fleet"."tasks_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"site_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"held" boolean DEFAULT false NOT NULL,
	"forklift_id" text,
	"pallet_id" text NOT NULL,
	"shipment_id" text,
	"truck_id" text,
	"dock_id" text,
	"from" jsonb NOT NULL,
	"to" jsonb NOT NULL,
	"look" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet"."trucks" (
	"id" text PRIMARY KEY NOT NULL,
	"carrier" text NOT NULL,
	"driver" text NOT NULL,
	"plate" text NOT NULL,
	"status" text DEFAULT 'off_site' NOT NULL,
	"site_id" text,
	"shipment_id" text,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identity"."device_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"hash" text NOT NULL,
	"sites" jsonb,
	"created_at" timestamptz NOT NULL,
	"revoked_at" timestamptz
);
--> statement-breakpoint
CREATE TABLE "identity"."sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"previous_hash" text,
	"rotated_at" timestamptz NOT NULL,
	"expires_at" timestamptz NOT NULL,
	"revoked_at" timestamptz
);
--> statement-breakpoint
CREATE TABLE "identity"."users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"sites" jsonb,
	"password_hash" text NOT NULL,
	"failed_logins" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamptz,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "inventory"."movements" (
	"pallet_id" text NOT NULL,
	"site_id" text NOT NULL,
	"delta" integer NOT NULL,
	"at" timestamptz NOT NULL,
	"source" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory"."pallets" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text,
	"sku_id" text NOT NULL,
	"units" integer NOT NULL,
	"weight_kg" double precision NOT NULL,
	"lot" text NOT NULL,
	"received_at" timestamptz,
	"status" text NOT NULL,
	"slot" integer,
	"location" text NOT NULL,
	"shipment_id" text,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory"."skus" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"look" text NOT NULL,
	"units_per_pallet" integer NOT NULL,
	"unit_kg" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory"."stock_rules" (
	"site_id" text NOT NULL,
	"sku_id" text NOT NULL,
	"min_pallets" integer NOT NULL,
	CONSTRAINT "stock_rules_site_id_sku_id_pk" PRIMARY KEY("site_id","sku_id")
);
--> statement-breakpoint
CREATE TABLE "shipments"."shipments" (
	"id" text PRIMARY KEY NOT NULL,
	"customer" text NOT NULL,
	"carrier" text NOT NULL,
	"truck_id" text NOT NULL,
	"origin_site_id" text,
	"dest_site_id" text,
	"origin" text NOT NULL,
	"destination" text NOT NULL,
	"status" text NOT NULL,
	"held" boolean DEFAULT false NOT NULL,
	"pallets" integer NOT NULL,
	"weight_kg" double precision DEFAULT 0 NOT NULL,
	"due_at" timestamptz NOT NULL,
	"confirmed_at" timestamptz NOT NULL,
	"picked_at" timestamptz,
	"loaded_at" timestamptz,
	"departed_at" timestamptz,
	"delivered_at" timestamptz,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sites"."sites" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"address" text NOT NULL,
	"capacity" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "yard"."docks" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"index" integer NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'available' NOT NULL,
	"truck_id" text,
	"blocked_until" timestamptz,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "yard"."visits" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"truck_id" text NOT NULL,
	"shipment_id" text NOT NULL,
	"purpose" text NOT NULL,
	"state" text NOT NULL,
	"dock_id" text,
	"stage_slot" integer,
	"total" integer NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"held" boolean DEFAULT false NOT NULL,
	"arrived_at" timestamptz NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "identity"."sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "identity"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."pallets" ADD CONSTRAINT "pallets_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "inventory"."skus"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory"."stock_rules" ADD CONSTRAINT "stock_rules_sku_id_skus_id_fk" FOREIGN KEY ("sku_id") REFERENCES "inventory"."skus"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_pending" ON "platform"."outbox" USING btree ("done","id");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_open_cause" ON "alerts"."alerts" USING btree ("cause") WHERE "alerts"."alerts"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "alerts_site" ON "alerts"."alerts" USING btree ("site_id","opened_at");--> statement-breakpoint
CREATE INDEX "tasks_open" ON "fleet"."tasks" USING btree ("site_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_one_per_forklift" ON "fleet"."tasks" USING btree ("forklift_id") WHERE "fleet"."tasks"."status" = 'assigned';--> statement-breakpoint
CREATE INDEX "sessions_user" ON "identity"."sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "movements_day" ON "inventory"."movements" USING btree ("site_id","at");--> statement-breakpoint
CREATE INDEX "pallets_stock" ON "inventory"."pallets" USING btree ("site_id","sku_id","status");--> statement-breakpoint
CREATE INDEX "pallets_shipment" ON "inventory"."pallets" USING btree ("shipment_id");--> statement-breakpoint
CREATE INDEX "shipments_truck" ON "shipments"."shipments" USING btree ("truck_id","status");--> statement-breakpoint
CREATE INDEX "shipments_delivered" ON "shipments"."shipments" USING btree ("delivered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "visits_one_open_per_truck" ON "yard"."visits" USING btree ("truck_id") WHERE "yard"."visits"."state" <> 'departed';--> statement-breakpoint
CREATE UNIQUE INDEX "visits_one_truck_per_dock" ON "yard"."visits" USING btree ("dock_id") WHERE "yard"."visits"."state" in ('assigned', 'docked');--> statement-breakpoint
CREATE INDEX "visits_site" ON "yard"."visits" USING btree ("site_id","state");