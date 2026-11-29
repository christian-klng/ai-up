CREATE TYPE "public"."call_invite_source" AS ENUM('direct', 'link');--> statement-breakpoint
CREATE TABLE "call_invitees" (
	"meeting_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"source" "call_invite_source" DEFAULT 'direct' NOT NULL,
	"invited_by" text,
	"hidden_at" timestamp with time zone,
	"mailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_invitees_meeting_id_user_id_pk" PRIMARY KEY("meeting_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "meetings" ALTER COLUMN "space_id" DROP NOT NULL;--> statement-breakpoint
-- Private calls (docs/private-calls.md) have no space, so a meeting carries its community itself.
-- Three steps on a filled table: add nullable, take the community from the space, then NOT NULL.
ALTER TABLE "meetings" ADD COLUMN "community_id" text;--> statement-breakpoint
UPDATE "meetings" m SET "community_id" = ms."community_id" FROM "meeting_spaces" ms WHERE ms."id" = m."space_id";--> statement-breakpoint
ALTER TABLE "meetings" ALTER COLUMN "community_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "call_invitees" ADD CONSTRAINT "call_invitees_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_invitees" ADD CONSTRAINT "call_invitees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_invitees" ADD CONSTRAINT "call_invitees_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_invitees_user_idx" ON "call_invitees" USING btree ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meetings_community_status_idx" ON "meetings" USING btree ("community_id","status");