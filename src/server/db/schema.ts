import { relations, sql } from "drizzle-orm";
import type { CollectionLayout, CollectionSort } from "@/lib/collection-layouts";
import type { FormContactMode, FormResponse, FormSuccess, FormTexts } from "@/lib/collection-forms";
import type { LandingDefinition } from "@/lib/landing-schema";
import type { TemplateEvaluation } from "@/lib/structures/evaluation";
import type { StructureDefinition, StructureEntryMeta } from "@/lib/structures/types";
import {
  boolean,
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Database schema (Phase 1: identity, settings, media, API keys, notifications, audit log).
 * Column names are snake_case via `casing: "snake_case"` on the drizzle client.
 */

export const userRoleEnum = pgEnum("user_role", ["member", "admin"]);
export const userStatusEnum = pgEnum("user_status", ["pending", "active", "suspended"]);
export const localeEnum = pgEnum("locale", ["de", "en"]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

// ---------------------------------------------------------------------------
// Identity (Better Auth core tables + our extensions)
// ---------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // --- AI-Up extensions ---
    /**
     * @deprecated Never read for authorization – what someone may do is decided per community by
     * `community_members.role`. The column is kept so the migration is reversible and Better Auth's
     * additionalFields keep matching; remove it once no installation needs to roll back.
     */
    role: userRoleEnum("role").notNull().default("member"),
    /**
     * Account status, *not* membership: `active` = may sign in at all, `suspended` = locked out
     * platform-wide, `pending` = not approved anywhere yet. Per-community approval lives in
     * `community_members.status`.
     */
    status: userStatusEnum("status").notNull().default("pending"),
    locale: localeEnum("locale").notNull().default("de"),
    bio: text("bio"),
    avatarMediaId: uuid("avatar_media_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** System bot (workflow messages); hidden from member lists, cannot log in. One per community. */
    isBot: boolean("is_bot").notNull().default(false),
    ...timestamps,
  },
  (t) => [uniqueIndex("users_email_idx").on(t.email), index("users_status_idx").on(t.status)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("sessions_token_idx").on(t.token), index("sessions_user_idx").on(t.userId)],
);

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (t) => [index("accounts_user_idx").on(t.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

// ---------------------------------------------------------------------------
// Communities (tenants). The root community is the installation itself (id = ROOT_COMMUNITY_ID);
// members may create sub-communities when the root allows it (see docs/communities.md).
// ---------------------------------------------------------------------------

export type ThemeSettings = {
  /** Primary brand color as hex, e.g. "#2563eb" */
  primaryColor: string;
  /** Border radius in rem */
  radius: number;
  /** Default color mode */
  mode: "light" | "dark" | "system";
};

/**
 * The installation's own community. It owns everything that existed before communities were
 * introduced, is never deletable, and is the only one whose landing page is served on the main
 * domain. Kept as the literal "default" so the pre-existing app_settings row carries over.
 */
export const ROOT_COMMUNITY_ID = "default";

/**
 * One community. Was `app_settings` (a singleton) until 16.09.2026 – every column up to
 * `extra` is unchanged, which is why the migration renames the table instead of recreating it.
 *
 * Sub-communities (`parent_id` set) have all features of a normal community except
 * *Integrationen*: LiveKit and the storage layer are shared with the root (see domain/integrations.ts).
 */
export const communities = pgTable(
  "communities",
  {
    id: text("id").primaryKey().default(ROOT_COMMUNITY_ID),
    /** url segment for /c/<slug>/… and the sub-domain label; unique across the platform */
    slug: text("slug").notNull(),
    /** null = the root community; exactly one level is allowed (see domain/communities.ts) */
    parentId: text("parent_id").references((): AnyPgColumn => communities.id, { onDelete: "cascade" }),
    name: text("name").notNull().default("AI-Up"),
    tagline: text("tagline"),
    purpose: text("purpose"),
    logoMediaId: uuid("logo_media_id"),
    faviconMediaId: uuid("favicon_media_id"),
    theme: jsonb("theme").$type<ThemeSettings>().notNull().default({ primaryColor: "#2563eb", radius: 0.5, mode: "system" }),
    defaultLocale: localeEnum("default_locale").notNull().default("de"),
    /** @deprecated Seed source for the system agent's name; the live name lives in ai_agents. */
    botName: text("bot_name").notNull().default("Assistent"),
    /** Weekly agent token quota per member (weighted, see src/server/agents/usage.ts). 0 = no limit. */
    agentWeeklyTokenBudget: integer("agent_weekly_token_budget").notNull().default(0),
    /** Output tokens cost several times what input costs – this factor makes one comparable number. */
    agentOutputTokenWeight: integer("agent_output_token_weight").notNull().default(4),
    /** Serve the public landing page at "/"; when false, "/" redirects to /login resp. /home. */
    landingEnabled: boolean("landing_enabled").notNull().default(false),
    /** Serve the public imprint page at /imprint (404 when disabled). */
    imprintEnabled: boolean("imprint_enabled").notNull().default(false),
    /** Serve the public privacy page at /privacy (404 when disabled). */
    privacyEnabled: boolean("privacy_enabled").notNull().default(false),
    /** Root community only: may members create sub-communities? */
    allowMemberSubcommunities: boolean("allow_member_subcommunities").notNull().default(false),
    /** Root community only: may anyone with a confirmed address create one, account or not? */
    allowPublicCommunities: boolean("allow_public_communities").notNull().default(false),
    /** Is the public registration form open for this community? Sub-communities start closed. */
    allowRegistration: boolean("allow_registration").notNull().default(true),
    /** Encrypted JSON blobs for integrations are stored in dedicated tables later; keep generic extras here. */
    extra: jsonb("extra").$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text("created_by"),
    /** Soft delete: blocked immediately, purged by a worker job after the grace period. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("communities_slug_idx").on(t.slug), index("communities_parent_idx").on(t.parentId)],
);

/**
 * `community_id` for everything that belongs to exactly one community. A factory (not a shared
 * object) because each table needs its own column builders.
 */
const communityScope = () => ({
  communityId: text("community_id")
    .notNull()
    .references(() => communities.id, { onDelete: "cascade" }),
});

/** Same, but `null` means "belongs to the platform, not to a community" (account avatars, …). */
const optionalCommunityScope = () => ({
  communityId: text("community_id").references(() => communities.id, { onDelete: "cascade" }),
});

export const memberRoleEnum = pgEnum("member_role", ["member", "admin"]);
export const memberStatusEnum = pgEnum("member_status", ["pending", "active", "suspended"]);

/**
 * Membership of one account in one community. This – not `users.role` – decides what someone may
 * do: the same account can be an admin in one community and a pending applicant in another.
 * The approval workflow (registration message, approver) lives here for the same reason.
 */
export const communityMembers = pgTable(
  "community_members",
  {
    communityId: text("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRoleEnum("role").notNull().default("member"),
    status: memberStatusEnum("status").notNull().default("pending"),
    registrationMessage: text("registration_message"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedBy: text("approved_by"),
    /** Meeting invite link this membership was created through (null = regular registration) */
    invitedViaId: uuid("invited_via_id").references((): AnyPgColumn => meetingInvites.id, { onDelete: "set null" }),
    /** Set once the invited member has been taken to the meeting page (one-time redirect from /home) */
    inviteLandedAt: timestamp("invite_landed_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.communityId, t.userId] }),
    index("community_members_user_idx").on(t.userId),
    index("community_members_status_idx").on(t.communityId, t.status),
  ],
);

/**
 * The shareable join link of a community (one per community, admins only, off by default).
 * Mirrors `meeting_invites`: anyone holding an enabled link becomes an active member right away –
 * the admin vouches by switching it on.
 */
export const communityInvites = pgTable(
  "community_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    communityId: text("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    /** URL-safe random secret; the public URL is /join/<token> */
    token: text("token").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    useCount: integer("use_count").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("community_invites_token_idx").on(t.token), uniqueIndex("community_invites_community_idx").on(t.communityId)],
);

/**
 * A community's own domain (stage B, docs/communities.md §7). Only *custom* hosts live here – a
 * sub-domain of the app host is the community's slug and needs no row (§7.2, deviation noted there).
 *
 * A host is worthless until `verified_at` is set: it is proof that whoever entered it controls the
 * DNS. Without that proof anyone could claim a foreign domain, and the proxy would ask a certificate
 * authority for a certificate in its name. Unverified rows are therefore ignored everywhere except
 * in the admin screen that shows the visitor what to configure.
 */
export const communityDomains = pgTable(
  "community_domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    communityId: text("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    /** Lowercase, no port, no trailing dot – exactly what a `Host:` header carries. */
    host: text("host").notNull(),
    /** Random value the owner publishes as TXT `_aiup-verify.<host>`; regenerated on every re-add. */
    verifyToken: text("verify_token").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    /** Throttles the DNS lookup – checking is cheap for us and noisy for the resolver. */
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    /** The host links to this community are built with. At most one per community. */
    isPrimary: boolean("is_primary").notNull().default(false),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("community_domains_host_idx").on(t.host),
    index("community_domains_community_idx").on(t.communityId),
    // One primary per community, enforced by the database rather than by whoever writes next.
    uniqueIndex("community_domains_primary_idx").on(t.communityId).where(sql`${t.isPrimary}`),
  ],
);

// ---------------------------------------------------------------------------
// Site pages: the fixed landing/imprint/privacy plus up to five custom pages per community
// (docs/eigene-seiten.md). Append-only versions, current = max version.
// ---------------------------------------------------------------------------

/** A custom public page at "/<slug>" – its content lives in landing_page_versions. */
export const sitePages = pgTable(
  "site_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    /** Path segment, see src/lib/site-pages.ts (pattern, reserved names) */
    slug: text("slug").notNull(),
    /** Name in the admin tabs and the public navigation */
    title: text("title").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    showInNav: boolean("show_in_nav").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("site_pages_slug_idx").on(t.communityId, t.slug)],
);

export const landingPageVersions = pgTable(
  "landing_page_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    /** Which public page this version belongs to: landing | imprint | privacy | custom */
    page: text("page").notNull().default("landing"),
    /** Set for page "custom" only; the versions go with the page. */
    sitePageId: uuid("site_page_id").references(() => sitePages.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    definition: jsonb("definition").$type<LandingDefinition>().notNull(),
    /** ui | mcp */
    source: text("source").notNull().default("ui"),
    changeNote: text("change_note"),
    changedBy: text("changed_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("landing_page_versions_page_version_idx").on(t.communityId, t.page, t.version).where(sql`${t.sitePageId} is null`),
    uniqueIndex("landing_page_versions_site_page_version_idx").on(t.sitePageId, t.version).where(sql`${t.sitePageId} is not null`),
  ],
);

// ---------------------------------------------------------------------------
// Media files (uploads live on the volume; never overwritten)
// ---------------------------------------------------------------------------

export const mediaKindEnum = pgEnum("media_kind", ["image", "video", "audio", "file"]);

export const mediaFiles = pgTable(
  "media_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...optionalCommunityScope(),
    kind: mediaKindEnum("kind").notNull(),
    storagePath: text("storage_path").notNull(),
    originalName: text("original_name").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width"),
    height: integer("height"),
    durationSeconds: integer("duration_seconds"),
    /** Derived variants, e.g. { thumb: "path", sm: "path" } */
    variants: jsonb("variants").$type<Record<string, string>>().notNull().default({}),
    /** Which feature owns this file (avatar, logo, favicon, content, message, recording) */
    purpose: text("purpose").notNull(),
    uploadedBy: text("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("media_files_uploaded_by_idx").on(t.uploadedBy), index("media_files_sha_idx").on(t.sha256), index("media_files_community_idx").on(t.communityId)],
);

// ---------------------------------------------------------------------------
// API keys (for MCP / external tooling)
// ---------------------------------------------------------------------------

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("api_keys_hash_idx").on(t.keyHash), index("api_keys_user_idx").on(t.userId)],
);

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...optionalCommunityScope(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** e.g. member.pending, member.approved, contact.request, workflow.result */
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    /** Deep link + optional action payload */
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("notifications_user_unread_idx").on(t.userId, t.readAt), index("notifications_created_idx").on(t.createdAt)],
);

// ---------------------------------------------------------------------------
// Messenger: contact requests, conversations, messages
// ---------------------------------------------------------------------------

export const contactStatusEnum = pgEnum("contact_status", ["pending", "accepted", "declined", "blocked"]);

/**
 * A contact relation between two members. Messaging requires an accepted request.
 * One row per unordered pair: (requester, addressee) is unique and we look up both directions.
 */
export const contactRequests = pgTable(
  "contact_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    requesterId: text("requester_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    addresseeId: text("addressee_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: contactStatusEnum("status").notNull().default("pending"),
    message: text("message"),
    /** who blocked (only when status = blocked) */
    blockedBy: text("blocked_by"),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("contact_requests_pair_idx").on(t.communityId, t.requesterId, t.addresseeId),
    index("contact_requests_addressee_idx").on(t.addresseeId, t.status),
    index("contact_requests_requester_idx").on(t.requesterId, t.status),
  ],
);

export const conversationKindEnum = pgEnum("conversation_kind", ["direct", "group"]);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    kind: conversationKindEnum("kind").notNull().default("direct"),
    title: text("title"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    lastMessagePreview: text("last_message_preview"),
    lastMessageSenderId: text("last_message_sender_id"),
    ...timestamps,
  },
  (t) => [index("conversations_last_message_idx").on(t.lastMessageAt)],
);

export const conversationMembers = pgTable(
  "conversation_members",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }),
    muted: boolean("muted").notNull().default(false),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index("conversation_members_user_idx").on(t.userId)],
);

export type MessageAttachment = { mediaId: string; kind: "image" | "file"; name: string; mime: string; size: number; width?: number | null; height?: number | null };

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderId: text("sender_id").references(() => users.id, { onDelete: "set null" }),
    body: text("body").notNull().default(""),
    attachments: jsonb("attachments").$type<MessageAttachment[]>().notNull().default([]),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("messages_conversation_created_idx").on(t.conversationId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Workflows (engine room): definitions, versions, runs, steps, LLM providers
// ---------------------------------------------------------------------------

/** Trigger part of a workflow definition. `type` refers to the trigger registry (English ids). */
export type WorkflowTrigger = { type: string; config: Record<string, unknown> };
/** One step of a workflow: an action with config; templates use LiquidJS. */
export type WorkflowStep = {
  id: string;
  name?: string;
  action: string;
  config: Record<string, unknown>;
  /** Liquid expression – step runs only if it renders to a truthy value ("true", non-empty, non-"false"). */
  condition?: string;
  onError?: "stop" | "continue";
};
export type WorkflowDefinition = { name: string; description?: string | null; trigger: WorkflowTrigger; steps: WorkflowStep[] };

export const workflowStatusEnum = pgEnum("workflow_status", ["draft", "active", "paused"]);

export const workflows = pgTable(
  "workflows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    name: text("name").notNull(),
    description: text("description"),
    status: workflowStatusEnum("status").notNull().default("draft"),
    trigger: jsonb("trigger").$type<WorkflowTrigger>().notNull(),
    steps: jsonb("steps").$type<WorkflowStep[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    /** Toast visibility for members: all | admins */
    toastAudience: text("toast_audience").notNull().default("all"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("workflows_status_idx").on(t.status)],
);

export const workflowVersions = pgTable(
  "workflow_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workflowId: uuid("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    definition: jsonb("definition").$type<WorkflowDefinition>().notNull(),
    /** ui | mcp | system */
    source: text("source").notNull().default("ui"),
    changeNote: text("change_note"),
    changedBy: text("changed_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("workflow_versions_wf_version_idx").on(t.workflowId, t.version)],
);

export const runStatusEnum = pgEnum("run_status", ["queued", "running", "succeeded", "failed", "cancelled"]);

export type StepUsage = { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number; model?: string };

export const workflowRuns = pgTable(
  "workflow_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    workflowId: uuid("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    workflowVersion: integer("workflow_version").notNull(),
    workflowName: text("workflow_name").notNull(),
    status: runStatusEnum("status").notNull().default("queued"),
    triggerType: text("trigger_type").notNull(),
    triggerEvent: jsonb("trigger_event").$type<Record<string, unknown>>().notNull().default({}),
    /** Final template context snapshot (steps outputs) – handy for debugging and MCP */
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
    error: text("error"),
    /** user who triggered (manual runs / content authors) – used for notify_user audience "triggerUser" */
    triggeredBy: text("triggered_by").references(() => users.id, { onDelete: "set null" }),
    /** Runs spawned by other runs (create_content → content.created) carry the parent to prevent loops */
    parentRunId: uuid("parent_run_id"),
    depth: integer("depth").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("workflow_runs_wf_created_idx").on(t.workflowId, t.createdAt), index("workflow_runs_status_idx").on(t.status), index("workflow_runs_created_idx").on(t.createdAt)],
);

export const workflowRunSteps = pgTable(
  "workflow_run_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    index: integer("index").notNull(),
    stepId: text("step_id").notNull(),
    stepName: text("step_name"),
    actionType: text("action_type").notNull(),
    status: runStatusEnum("status").notNull().default("queued"),
    /** Rendered config (templates resolved) */
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb("output").$type<Record<string, unknown>>().notNull().default({}),
    error: text("error"),
    skipped: boolean("skipped").notNull().default(false),
    usage: jsonb("usage").$type<StepUsage>().notNull().default({}),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("workflow_run_steps_run_idx").on(t.runId, t.index)],
);

export const llmProviderKindEnum = pgEnum("llm_provider_kind", ["openrouter", "cortecs", "openai", "generic"]);

export type LlmModelInfo = {
  id: string;
  name?: string;
  contextLength?: number | null;
  /** e.g. ["temperature","top_p","max_tokens","response_format","structured_outputs","reasoning","tools"] */
  supportedParameters?: string[];
  pricing?: { prompt?: string; completion?: string } | null;
};

/** Reasoning levels a model may accept. Which ones are valid differs per model, hence a list. */
export const REASONING_LEVELS = ["none", "low", "medium", "high", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export const llmProviders = pgTable(
  "llm_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    name: text("name").notNull(),
    kind: llmProviderKindEnum("kind").notNull().default("generic"),
    baseUrl: text("base_url").notNull(),
    /** AES-256-GCM encrypted (see src/server/crypto.ts) */
    apiKeyEncrypted: text("api_key_encrypted"),
    extraHeaders: jsonb("extra_headers").$type<Record<string, string>>().notNull().default({}),
    availableModels: jsonb("available_models").$type<LlmModelInfo[]>().notNull().default([]),
    enabledModels: jsonb("enabled_models").$type<string[]>().notNull().default([]),
    defaultModel: text("default_model"),
    isDefault: boolean("is_default").notNull().default(false),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
    ...timestamps,
  },
);

/**
 * What a model can do, maintained by the admin (see docs/modell-faehigkeiten.md).
 *
 * Most OpenAI-compatible providers do not report capabilities – `supported_parameters` is an
 * OpenRouter extension. Without this table the app has to guess, which silently disables reasoning
 * and cannot filter models that lack tool calling. Rows are keyed by model id alone: the same model
 * behaves the same across gateways.
 *
 * Every column is nullable on purpose: null means "not stated", which is not the same as "cannot",
 * and falls back to whatever the provider reports resp. the heuristic (see llm/capabilities.ts).
 */
export const llmModelCapabilities = pgTable(
  "llm_model_capabilities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    modelId: text("model_id").notNull(),
    tools: boolean("tools"),
    structuredOutputs: boolean("structured_outputs"),
    vision: boolean("vision"),
    /** null = unknown; [] = the model has no reasoning knob; else the accepted levels */
    reasoningLevels: jsonb("reasoning_levels").$type<ReasoningLevel[]>(),
    contextLength: integer("context_length"),
    notes: text("notes"),
    /** where the entry comes from, usually the vendor's documentation URL */
    source: text("source").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("llm_model_capabilities_model_idx").on(t.modelId)],
);

// ---------------------------------------------------------------------------
// AI agents (chat with tools; see docs/ki-agenten.md)
// ---------------------------------------------------------------------------

/**
 * One configurable agent. Exactly one row is the system agent (`is_system`, seeded with
 * SYSTEM_AGENT_ID); it is the default agent every member sees and doubles as the messenger
 * identity of the system bot (`bot_user_id` → users."system-bot"). Later rows carry an
 * `owner_id` and belong to a single member.
 * Name and avatar are mirrored onto the bot user so the messenger keeps working (domain/bot.ts).
 */
export const aiAgents = pgTable(
  "ai_agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    /** url segment: /agents/<slug> */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    avatarMediaId: uuid("avatar_media_id"),
    /** null = the admin's default provider resp. its default model */
    providerId: uuid("provider_id").references(() => llmProviders.id, { onDelete: "set null" }),
    model: text("model"),
    /** empty = DEFAULT_AGENT_SYSTEM_PROMPT (src/server/domain/agents.ts) */
    systemPrompt: text("system_prompt").notNull().default(""),
    temperature: text("temperature"),
    maxTokens: integer("max_tokens"),
    reasoningEffort: text("reasoning_effort").$type<ReasoningLevel>(),
    /** hard stop for the agentic loop: tool rounds per turn */
    maxSteps: integer("max_steps").notNull().default(12),
    /** hard stop for the agentic loop: total tokens per turn */
    maxTokensPerTurn: integer("max_tokens_per_turn").notNull().default(120_000),
    isSystem: boolean("is_system").notNull().default(false),
    /** system agent only: the users row it speaks as in the messenger */
    botUserId: text("bot_user_id").references(() => users.id, { onDelete: "set null" }),
    /** null = available to everyone (the system agent); later: the owning member */
    ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("ai_agents_slug_idx").on(t.communityId, t.slug),
    index("ai_agents_owner_idx").on(t.ownerId),
    // One system agent per community (partial index: only is_system rows take part).
    uniqueIndex("ai_agents_system_idx").on(t.communityId).where(sql`${t.isSystem}`),
  ],
);

/** Work mode of a thread: read-only assistance vs. curating the collections (write tools). */
export const agentThreadModeEnum = pgEnum("agent_thread_mode", ["assist", "curate"]);
export const agentMessageRoleEnum = pgEnum("agent_message_role", ["user", "assistant", "tool"]);
/** `awaiting_approval` parks a write tool call until the user confirms it (phase D). */
export const agentMessageStatusEnum = pgEnum("agent_message_status", ["streaming", "complete", "awaiting_approval", "error", "cancelled"]);

export const agentThreads = pgTable(
  "agent_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => aiAgents.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull().default(""),
    mode: agentThreadModeEnum("mode").notNull().default("assist"),
    /** always = confirm every write tool call, never = run them straight away */
    writeApproval: text("write_approval").$type<"always" | "never">().notNull().default("always"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("agent_threads_user_idx").on(t.userId, t.agentId, t.lastMessageAt)],
);

/** Which collections this thread may read resp. write. No rows = every collection is readable. */
export const agentThreadCollections = pgTable(
  "agent_thread_collections",
  {
    threadId: uuid("thread_id")
      .notNull()
      .references(() => agentThreads.id, { onDelete: "cascade" }),
    areaId: uuid("area_id")
      .notNull()
      .references(() => knowledgeAreas.id, { onDelete: "cascade" }),
    access: text("access").$type<"read" | "write">().notNull().default("read"),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.areaId] })],
);

/**
 * Entries whose markdown is rendered into the system prompt (the "CLAUDE.md" pattern):
 * a writing style, an evaluation yardstick, a document format. Any entry qualifies.
 */
export const agentThreadInstructions = pgTable(
  "agent_thread_instructions",
  {
    threadId: uuid("thread_id")
      .notNull()
      .references(() => agentThreads.id, { onDelete: "cascade" }),
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.contentId] })],
);

export const agentMessages = pgTable(
  "agent_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => agentThreads.id, { onDelete: "cascade" }),
    role: agentMessageRoleEnum("role").notNull(),
    content: text("content").notNull().default(""),
    /** assistant: the calls it asked for; arguments stay raw JSON strings */
    toolCalls: jsonb("tool_calls").$type<{ id: string; name: string; arguments: string }[]>(),
    /** tool: which call this answers */
    toolCallId: text("tool_call_id"),
    toolName: text("tool_name"),
    status: agentMessageStatusEnum("status").notNull().default("complete"),
    error: text("error"),
    /** per assistant message – the basis for the weekly quota (see docs/ki-agenten.md 1.7) */
    usage: jsonb("usage").$type<{ promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number }>(),
    model: text("model"),
    /** tool round inside one turn */
    stepNo: integer("step_no").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_messages_thread_idx").on(t.threadId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Questions (workflow action "ask_user": mini forms shown bottom-left)
// ---------------------------------------------------------------------------

export type QuestionField =
  | { key: string; type: "single_choice"; label: string; options: string[]; required?: boolean }
  | { key: string; type: "multi_choice"; label: string; options: string[]; required?: boolean }
  | { key: string; type: "text"; label: string; placeholder?: string; required?: boolean }
  | { key: string; type: "rating"; label: string; max?: number; required?: boolean }
  | { key: string; type: "yes_no"; label: string; required?: boolean }
  | { key: string; type: "cta"; label: string; buttonLabel: string; href?: string };

export type QuestionAudience = { type: "triggerUser" | "admins" | "all" | "users"; userIds: string[] };

export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    /** Stable key from the ask_user step config – the `question.answered` trigger filters on it */
    questionKey: text("question_key").notNull(),
    workflowId: uuid("workflow_id").references(() => workflows.id, { onDelete: "set null" }),
    runId: uuid("run_id").references(() => workflowRuns.id, { onDelete: "set null" }),
    stepId: text("step_id"),
    title: text("title").notNull(),
    description: text("description"),
    fields: jsonb("fields").$type<QuestionField[]>().notNull().default([]),
    audience: jsonb("audience").$type<QuestionAudience>().notNull().default({ type: "all", userIds: [] }),
    /** resolved recipient ids at creation time (empty = everyone active) */
    recipientIds: jsonb("recipient_ids").$type<string[]>().notNull().default([]),
    allowDismiss: boolean("allow_dismiss").notNull().default(true),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("questions_key_idx").on(t.questionKey), index("questions_open_idx").on(t.closedAt, t.createdAt)],
);

export const questionResponses = pgTable(
  "question_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    questionId: uuid("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    answers: jsonb("answers").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [uniqueIndex("question_responses_q_user_idx").on(t.questionId, t.userId)],
);

export const questionDismissals = pgTable(
  "question_dismissals",
  {
    questionId: uuid("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.questionId, t.userId] })],
);

// ---------------------------------------------------------------------------
// Meetings: spaces, meetings (protocol / audio / video), protocol versions, participants
// ---------------------------------------------------------------------------

export const meetingSpaces = pgTable(
  "meeting_spaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    purpose: text("purpose").notNull(),
    description: text("description"),
    icon: text("icon").notNull().default("calendar"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("meeting_spaces_slug_idx").on(t.communityId, t.slug), index("meeting_spaces_sort_idx").on(t.communityId, t.sortOrder)],
);

export const meetingKindEnum = pgEnum("meeting_kind", ["protocol", "audio", "video"]);
export const meetingStatusEnum = pgEnum("meeting_status", ["scheduled", "live", "ended"]);
export const recordingStatusEnum = pgEnum("recording_status", ["none", "recording", "processing", "available", "failed"]);

/**
 * A meeting lives in a space and is visible to the whole community. A **private call**
 * (docs/private-calls.md) is a meeting without a space (`space_id IS NULL`): only its creator, the
 * people in `call_invitees` and the community's admins may see it. Every existing meeting query joins
 * the space with an inner join, so private calls stay out of them by construction – read them only
 * through `src/server/domain/calls.ts`.
 */
export const meetings = pgTable(
  "meetings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    /** null = private call */
    spaceId: uuid("space_id").references(() => meetingSpaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    kind: meetingKindEnum("kind").notNull().default("protocol"),
    status: meetingStatusEnum("status").notNull().default("scheduled"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    hostId: text("host_id").references(() => users.id, { onDelete: "set null" }),
    /** current protocol (markdown); history in meeting_protocol_versions */
    protocolMarkdown: text("protocol_markdown"),
    protocolVersion: integer("protocol_version").notNull().default(0),
    /** LiveKit room name (= meeting id by convention) */
    roomName: text("room_name"),
    recordingEnabled: boolean("recording_enabled").notNull().default(false),
    recordingStatus: recordingStatusEnum("recording_status").notNull().default("none"),
    recordingEgressId: text("recording_egress_id"),
    recordingMediaId: uuid("recording_media_id").references(() => mediaFiles.id, { onDelete: "set null" }),
    recordingError: text("recording_error"),
    /** optional cover image (purpose "meeting", publicly served – used as OpenGraph image of the invite page) */
    coverMediaId: uuid("cover_media_id").references(() => mediaFiles.id, { onDelete: "set null" }),
    /** transcript of the recording (markdown), written by the set_meeting_transcript workflow action */
    transcriptMarkdown: text("transcript_markdown"),
    /** live participant count (maintained by webhooks) */
    participantCount: integer("participant_count").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("meetings_space_idx").on(t.spaceId, t.startsAt),
    index("meetings_status_idx").on(t.status),
    index("meetings_room_idx").on(t.roomName),
    index("meetings_community_status_idx").on(t.communityId, t.status),
  ],
);

export const meetingProtocolVersions = pgTable(
  "meeting_protocol_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    versionNo: integer("version_no").notNull(),
    body: text("body").notNull(),
    changeNote: text("change_note"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("meeting_protocol_versions_idx").on(t.meetingId, t.versionNo)],
);

export const meetingParticipants = pgTable(
  "meeting_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    /** LiveKit participant identity / sid for matching webhook events */
    identity: text("identity").notNull(),
    displayName: text("display_name"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
  },
  (t) => [index("meeting_participants_meeting_idx").on(t.meetingId, t.joinedAt), index("meeting_participants_user_idx").on(t.userId)],
);

/** Append-only log of finished recordings; meetings.recordingMediaId points at the newest one. */
export const meetingRecordings = pgTable(
  "meeting_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    mediaId: uuid("media_id")
      .notNull()
      .references(() => mediaFiles.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meeting_recordings_meeting_idx").on(t.meetingId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Live AI in meetings (docs/live-ki-agenten.md): a listener transcribes every participant live
// ---------------------------------------------------------------------------

export const liveSttProviderEnum = pgEnum("live_stt_provider", ["mistral"]);

/**
 * Per-community live transcription settings. The community pays: the recogniser runs on the key its
 * admin enters here – nothing is inherited from the root or the operator.
 */
export const communityLiveSettings = pgTable("community_live_settings", {
  communityId: text("community_id")
    .primaryKey()
    .references(() => communities.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  sttProvider: liveSttProviderEnum("stt_provider").notNull().default("mistral"),
  sttModel: text("stt_model").notNull().default("voxtral-mini-transcribe-realtime-2602"),
  /** AES-256-GCM encrypted (see src/server/crypto.ts) */
  sttApiKeyEncrypted: text("stt_api_key_encrypted"),
  sttCheckedAt: timestamp("stt_checked_at", { withTimezone: true }),
  sttLastError: text("stt_last_error"),
  ...timestamps,
});

/** Final utterances reported by the listener. `id` comes from the listener, so re-sends are idempotent. */
export const meetingTranscriptSegments = pgTable(
  "meeting_transcript_segments",
  {
    id: uuid("id").primaryKey(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    /** LiveKit room sid – separates the sessions of a reopened meeting */
    session: text("session").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    speakerName: text("speaker_name").notNull(),
    trackSid: text("track_sid").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    text: text("text").notNull(),
    language: text("language"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meeting_transcript_segments_meeting_idx").on(t.meetingId, t.startedAt)],
);

/**
 * Live AI consumption per community, meeting and day – the basis for limits and the admin overview.
 * The meeting reference is kept loose so a deleted meeting still counts toward the month.
 */
export const meetingLiveUsage = pgTable(
  "meeting_live_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    meetingId: uuid("meeting_id").references(() => meetings.id, { onDelete: "set null" }),
    /** calendar day in the app time zone, YYYY-MM-DD */
    day: text("day").notNull(),
    audioSeconds: integer("audio_seconds").notNull().default(0),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    ...timestamps,
  },
  (t) => [uniqueIndex("meeting_live_usage_idx").on(t.communityId, t.meetingId, t.day)],
);

/**
 * The shareable invite link of a meeting (one per meeting, admins only, off by default). Anyone
 * holding an enabled link may register and is activated immediately – the admin vouches by switching
 * it on. Accounts remember the link (users.invitedViaId), i.e. the meeting they came through.
 */
export const meetingInvites = pgTable(
  "meeting_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    /** URL-safe random secret; the public URL is /invite/<token> */
    token: text("token").notNull(),
    /** switched on by an admin; a disabled link shows "invitation not valid" */
    enabled: boolean("enabled").notNull().default(false),
    /** number of accounts created through this link */
    useCount: integer("use_count").notNull().default(0),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("meeting_invites_token_idx").on(t.token), uniqueIndex("meeting_invites_meeting_idx").on(t.meetingId)],
);

export const callInviteSourceEnum = pgEnum("call_invite_source", ["direct", "link"]);

/**
 * Who may see and join a private call besides its creator (docs/private-calls.md 3.2): members the
 * creator invited (`direct`) and people who came through the call's invite link (`link`).
 */
export const callInvitees = pgTable(
  "call_invitees",
  {
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: callInviteSourceEnum("source").notNull().default("direct"),
    invitedBy: text("invited_by").references(() => users.id, { onDelete: "set null" }),
    /** "remove from my history" – hides the call for this person only */
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
    /** invitation mail sent – at most one per call and person, even after re-inviting */
    mailedAt: timestamp("mailed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.meetingId, t.userId] }), index("call_invitees_user_idx").on(t.userId, t.createdAt)],
);

// ---------------------------------------------------------------------------
// Integrations (LiveKit, later Nextcloud …): public config as JSON + encrypted secrets
// ---------------------------------------------------------------------------

export const integrations = pgTable("integrations", {
  /** e.g. "livekit" */
  id: text("id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  /** AES-256-GCM encrypted JSON of secret fields */
  secretsEncrypted: text("secrets_encrypted"),
  lastTestAt: timestamp("last_test_at", { withTimezone: true }),
  lastTestResult: text("last_test_result"),
  ...timestamps,
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...optionalCommunityScope(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    ip: text("ip"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("audit_log_created_idx").on(t.createdAt), index("audit_log_actor_idx").on(t.actorId)],
);

// ---------------------------------------------------------------------------
// Knowledge areas & contents (versioned)
// ---------------------------------------------------------------------------

export const knowledgeAreas = pgTable(
  "knowledge_areas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /** Required: what this area is for. Shown to members and embedded into LLM prompts. */
    purpose: text("purpose").notNull(),
    description: text("description"),
    /** lucide icon key, see src/components/knowledge/area-icon.tsx */
    icon: text("icon").notNull().default("book"),
    /** member view layout, see src/lib/collection-layouts.ts */
    layout: text("layout").$type<CollectionLayout>().notNull().default("grid"),
    /** member view entry order (pinned always first), see src/lib/collection-layouts.ts */
    sortMode: text("sort_mode").$type<CollectionSort>().notNull().default("updated"),
    sortOrder: integer("sort_order").notNull().default(0),
    /** Published entries may appear on public pages (posts sections, docs/eigene-seiten.md 7). */
    publicOnSite: boolean("public_on_site").notNull().default(false),
    /** Members can upvote entries, one vote each (feature voting, src/server/domain/votes.ts). */
    votingEnabled: boolean("voting_enabled").notNull().default(false),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("knowledge_areas_slug_idx").on(t.communityId, t.slug), index("knowledge_areas_sort_idx").on(t.communityId, t.sortOrder)],
);

export const contentTypeEnum = pgEnum("content_type", ["markdown", "image", "video", "link", "structured"]);

/**
 * Content templates ("Vorlagen"): standalone, admin-managed structure
 * definitions. Admins assign them per collection (knowledge_area_templates);
 * a collection without assignments offers the seeded system templates
 * (is_system, src/lib/structures/defaults.ts — not editable or deletable).
 * Definition JSON lives in src/lib/structures/types.ts; validated via
 * src/lib/structures/validate.ts. Entries keep a full definition snapshot,
 * so templates can change or disappear without breaking existing entries.
 */
export const contentTemplates = pgTable(
  "content_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...optionalCommunityScope(),
    name: text("name").notNull(),
    description: text("description"),
    /** lucide icon key, same set as collection icons */
    icon: text("icon").notNull().default("file-text"),
    definition: jsonb("definition").$type<StructureDefinition>().notNull(),
    /** LLM checks run after every entry save; NOT part of the entry snapshot – the current
     * criteria always win (empty criteria = evaluation off). See lib/structures/evaluation.ts. */
    evaluation: jsonb("evaluation").$type<TemplateEvaluation>().notNull().default({ providerId: "default", model: "default", criteria: [] }),
    version: integer("version").notNull().default(1),
    isSystem: boolean("is_system").notNull().default(false),
    /** stable key for system templates: text | image | link | video */
    systemKey: text("system_key"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("content_templates_system_key_idx").on(t.systemKey)],
);

export const contentTemplateVersions = pgTable(
  "content_template_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => contentTemplates.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    definition: jsonb("definition").$type<StructureDefinition>().notNull(),
    changeNote: text("change_note"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("content_template_versions_no_idx").on(t.templateId, t.version)],
);

/** Which templates an admin offers in a collection. No rows = system templates. */
export const knowledgeAreaTemplates = pgTable(
  "knowledge_area_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    areaId: uuid("area_id")
      .notNull()
      .references(() => knowledgeAreas.id, { onDelete: "cascade" }),
    templateId: uuid("template_id")
      .notNull()
      .references(() => contentTemplates.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [uniqueIndex("knowledge_area_templates_pair_idx").on(t.areaId, t.templateId), index("knowledge_area_templates_area_idx").on(t.areaId)],
);

/** Type-specific metadata stored on each version. */
export type LinkPreview = {
  title?: string;
  description?: string;
  image?: string;
  siteName?: string;
  fetchedAt?: string;
};
export type ContentVersionMeta = {
  /** link/image/video by URL: preview + provider info */
  preview?: LinkPreview;
  /** video: youtube | vimeo | file | url */
  provider?: "youtube" | "vimeo" | "file" | "url";
  /** embed id for youtube/vimeo */
  embedId?: string;
  /** image/video dimensions if known */
  width?: number;
  height?: number;
  /** optional caption/alt text for images */
  alt?: string;
  /** structured entries: definition snapshot + answers (self-contained) */
  structure?: StructureEntryMeta;
};

export const contents = pgTable(
  "contents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    areaId: uuid("area_id")
      .notNull()
      .references(() => knowledgeAreas.id, { onDelete: "cascade" }),
    type: contentTypeEnum("type").notNull(),
    title: text("title").notNull(),
    /** Points at the latest version (no FK to avoid a cycle; maintained by the domain layer). */
    currentVersionId: uuid("current_version_id"),
    versionCount: integer("version_count").notNull().default(0),
    authorId: text("author_id").references(() => users.id, { onDelete: "set null" }),
    lastEditedBy: text("last_edited_by").references(() => users.id, { onDelete: "set null" }),
    pinned: boolean("pinned").notNull().default(false),
    /** Sent in through the collection's public form by someone outside the community (no author). */
    external: boolean("external").notNull().default(false),
    /** Set by an admin: shown on public pages while the collection is public_on_site (current version). */
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** Address on public pages; created at the first publish and kept when the title changes. */
    slug: text("slug"),
    /** Denormalized text for search (title + body/url/preview) */
    searchText: text("search_text").notNull().default(""),
    /** Denormalized count of content_votes, maintained by src/server/domain/votes.ts (sort "votes"). */
    voteCount: integer("vote_count").notNull().default(0),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("contents_area_idx").on(t.areaId, t.createdAt),
    uniqueIndex("contents_area_slug_idx").on(t.areaId, t.slug),
    index("contents_published_idx").on(t.areaId, t.publishedAt),
    index("contents_type_idx").on(t.type),
    index("contents_author_idx").on(t.authorId),
  ],
);

/**
 * One upvote per member and entry (feature voting). Only in collections with voting_enabled;
 * contents.vote_count mirrors the row count. A vote is not a version and touches no updated_at.
 */
export const contentVotes = pgTable(
  "content_votes",
  {
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.contentId, t.userId] }), index("content_votes_user_idx").on(t.userId)],
);

export const contentVersions = pgTable(
  "content_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    versionNo: integer("version_no").notNull(),
    title: text("title").notNull(),
    bodyMarkdown: text("body_markdown"),
    mediaId: uuid("media_id").references(() => mediaFiles.id, { onDelete: "set null" }),
    url: text("url"),
    meta: jsonb("meta").$type<ContentVersionMeta>().notNull().default({}),
    changeNote: text("change_note"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("content_versions_content_no_idx").on(t.contentId, t.versionNo)],
);

/**
 * Uploads the current version of an entry points at (its markdown and its media field). Lets
 * /api/files decide with one indexed lookup whether a file belongs to a published entry – see
 * isPublishedEntryMedia(). Rewritten with every version, backfilled when an entry is published.
 */
export const contentMedia = pgTable(
  "content_media",
  {
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    mediaId: uuid("media_id")
      .notNull()
      .references(() => mediaFiles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.contentId, t.mediaId] }), index("content_media_media_idx").on(t.mediaId)],
);

/**
 * External channel of a collection (docs/externe-formulare.md): one template published as a form
 * at /f/<token> that people outside the community fill in. One per collection, off by default;
 * the token stays stable across toggles, like the invite links.
 */
export const collectionForms = pgTable(
  "collection_forms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    areaId: uuid("area_id")
      .notNull()
      .references(() => knowledgeAreas.id, { onDelete: "cascade" }),
    /** URL-safe random secret; the public URL is /f/<token> */
    token: text("token").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    /** The template the form is made of; submissions snapshot its current version. */
    templateId: uuid("template_id").references(() => contentTemplates.id, { onDelete: "set null" }),
    /** Element keys shown to outsiders; everything else stays internal (src/lib/collection-forms.ts). */
    fieldKeys: jsonb("field_keys").$type<string[]>().notNull().default([]),
    texts: jsonb("texts").$type<FormTexts>().notNull(),
    /** Built-in name/e-mail fields: off | optional | required */
    contact: text("contact").$type<FormContactMode>().notNull().default("off"),
    success: jsonb("success").$type<FormSuccess>().notNull(),
    /** Workflows may answer senders by e-mail (action reply_to_submitter); off by default. */
    mailReply: boolean("mail_reply").notNull().default(false),
    /** Submissions accepted per day – the cap on what a flood can cost. */
    dailyLimit: integer("daily_limit").notNull().default(200),
    submissionCount: integer("submission_count").notNull().default(0),
    /** The admin who last switched the form on. */
    enabledBy: text("enabled_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("collection_forms_token_idx").on(t.token), uniqueIndex("collection_forms_area_idx").on(t.areaId)],
);

/**
 * One submission through a collection form. Holds what must not sit in the entry itself: the
 * sender's contact details (admins only – never in the entry text, the search or an agent's
 * context) and, later, the answer a workflow writes for the sender.
 */
export const formSubmissions = pgTable(
  "form_submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ...communityScope(),
    formId: uuid("form_id")
      .notNull()
      .references(() => collectionForms.id, { onDelete: "cascade" }),
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    /** sha256 of the key the sender got back; lets them fetch a workflow's answer later */
    accessKeyHash: text("access_key_hash").notNull(),
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    /** The sender agreed to be answered by e-mail. */
    mailConsent: boolean("mail_consent").notNull().default(false),
    /** Page the form was embedded in, as reported by the browser */
    pageUrl: text("page_url"),
    /** Answer for the sender written by a workflow; null = the form's static message applies. */
    response: jsonb("response").$type<FormResponse>(),
    /** Set when a workflow mailed the sender – at most once per submission. */
    mailSentAt: timestamp("mail_sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("form_submissions_content_idx").on(t.contentId), index("form_submissions_form_idx").on(t.formId, t.createdAt)],
);

export const evaluationStatusEnum = pgEnum("evaluation_status", ["pass", "fail", "error"]);

/**
 * One LLM verdict per (entry version, criterion). Written by the worker after every
 * entry save; rows stay bound to the version so the history keeps its verdicts.
 */
export const contentEvaluations = pgTable(
  "content_evaluations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contentId: uuid("content_id")
      .notNull()
      .references(() => contents.id, { onDelete: "cascade" }),
    versionId: uuid("version_id")
      .notNull()
      .references(() => contentVersions.id, { onDelete: "cascade" }),
    templateId: uuid("template_id").references(() => contentTemplates.id, { onDelete: "set null" }),
    criterionKey: text("criterion_key").notNull(),
    /** criterion as it was at judging time – keeps the reason interpretable after edits */
    criterionTitle: text("criterion_title").notNull(),
    criterionInstruction: text("criterion_instruction").notNull(),
    status: evaluationStatusEnum("status").notNull(),
    reason: text("reason"),
    providerId: uuid("provider_id").references(() => llmProviders.id, { onDelete: "set null" }),
    model: text("model"),
    usage: jsonb("usage").$type<{ promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("content_evaluations_version_criterion_idx").on(t.versionId, t.criterionKey), index("content_evaluations_content_idx").on(t.contentId)],
);

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export const knowledgeAreasRelations = relations(knowledgeAreas, ({ many }) => ({
  contents: many(contents),
  templates: many(knowledgeAreaTemplates),
}));

export const contentTemplatesRelations = relations(contentTemplates, ({ many }) => ({
  versions: many(contentTemplateVersions),
  assignments: many(knowledgeAreaTemplates),
}));

export const contentTemplateVersionsRelations = relations(contentTemplateVersions, ({ one }) => ({
  template: one(contentTemplates, { fields: [contentTemplateVersions.templateId], references: [contentTemplates.id] }),
}));

export const knowledgeAreaTemplatesRelations = relations(knowledgeAreaTemplates, ({ one }) => ({
  area: one(knowledgeAreas, { fields: [knowledgeAreaTemplates.areaId], references: [knowledgeAreas.id] }),
  template: one(contentTemplates, { fields: [knowledgeAreaTemplates.templateId], references: [contentTemplates.id] }),
}));

export const contentsRelations = relations(contents, ({ one, many }) => ({
  area: one(knowledgeAreas, { fields: [contents.areaId], references: [knowledgeAreas.id] }),
  author: one(users, { fields: [contents.authorId], references: [users.id] }),
  versions: many(contentVersions),
}));

export const contentEvaluationsRelations = relations(contentEvaluations, ({ one }) => ({
  content: one(contents, { fields: [contentEvaluations.contentId], references: [contents.id] }),
  version: one(contentVersions, { fields: [contentEvaluations.versionId], references: [contentVersions.id] }),
  template: one(contentTemplates, { fields: [contentEvaluations.templateId], references: [contentTemplates.id] }),
}));

export const contentVersionsRelations = relations(contentVersions, ({ one }) => ({
  content: one(contents, { fields: [contentVersions.contentId], references: [contents.id] }),
  media: one(mediaFiles, { fields: [contentVersions.mediaId], references: [mediaFiles.id] }),
  createdByUser: one(users, { fields: [contentVersions.createdBy], references: [users.id] }),
}));

export const usersRelations = relations(users, ({ many, one }) => ({
  sessions: many(sessions),
  notifications: many(notifications),
  avatar: one(mediaFiles, { fields: [users.avatarMediaId], references: [mediaFiles.id] }),
  memberships: many(communityMembers),
}));

export const communitiesRelations = relations(communities, ({ one, many }) => ({
  parent: one(communities, { fields: [communities.parentId], references: [communities.id], relationName: "parent" }),
  children: many(communities, { relationName: "parent" }),
  members: many(communityMembers),
  logo: one(mediaFiles, { fields: [communities.logoMediaId], references: [mediaFiles.id] }),
}));

export const communityMembersRelations = relations(communityMembers, ({ one }) => ({
  community: one(communities, { fields: [communityMembers.communityId], references: [communities.id] }),
  user: one(users, { fields: [communityMembers.userId], references: [users.id] }),
  invitedVia: one(meetingInvites, { fields: [communityMembers.invitedViaId], references: [meetingInvites.id] }),
}));

export const communityInvitesRelations = relations(communityInvites, ({ one }) => ({
  community: one(communities, { fields: [communityInvites.communityId], references: [communities.id] }),
}));

export const communityDomainsRelations = relations(communityDomains, ({ one }) => ({
  community: one(communities, { fields: [communityDomains.communityId], references: [communities.id] }),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(users, { fields: [notifications.userId], references: [users.id] }),
}));

export const contactRequestsRelations = relations(contactRequests, ({ one }) => ({
  requester: one(users, { fields: [contactRequests.requesterId], references: [users.id] }),
  addressee: one(users, { fields: [contactRequests.addresseeId], references: [users.id] }),
}));

export const conversationsRelations = relations(conversations, ({ many }) => ({
  members: many(conversationMembers),
  messages: many(messages),
}));

export const conversationMembersRelations = relations(conversationMembers, ({ one }) => ({
  conversation: one(conversations, { fields: [conversationMembers.conversationId], references: [conversations.id] }),
  user: one(users, { fields: [conversationMembers.userId], references: [users.id] }),
}));

export const workflowsRelations = relations(workflows, ({ many }) => ({
  versions: many(workflowVersions),
  runs: many(workflowRuns),
}));
export const workflowRunsRelations = relations(workflowRuns, ({ one, many }) => ({
  workflow: one(workflows, { fields: [workflowRuns.workflowId], references: [workflows.id] }),
  steps: many(workflowRunSteps),
}));
export const workflowRunStepsRelations = relations(workflowRunSteps, ({ one }) => ({
  run: one(workflowRuns, { fields: [workflowRunSteps.runId], references: [workflowRuns.id] }),
}));

export const meetingSpacesRelations = relations(meetingSpaces, ({ many }) => ({ meetings: many(meetings) }));
export const meetingsRelations = relations(meetings, ({ one, many }) => ({
  space: one(meetingSpaces, { fields: [meetings.spaceId], references: [meetingSpaces.id] }),
  host: one(users, { fields: [meetings.hostId], references: [users.id] }),
  recording: one(mediaFiles, { fields: [meetings.recordingMediaId], references: [mediaFiles.id] }),
  cover: one(mediaFiles, { fields: [meetings.coverMediaId], references: [mediaFiles.id] }),
  protocolVersions: many(meetingProtocolVersions),
  participants: many(meetingParticipants),
  recordings: many(meetingRecordings),
  invite: one(meetingInvites, { fields: [meetings.id], references: [meetingInvites.meetingId] }),
  invitees: many(callInvitees),
}));
export const meetingRecordingsRelations = relations(meetingRecordings, ({ one }) => ({
  meeting: one(meetings, { fields: [meetingRecordings.meetingId], references: [meetings.id] }),
  media: one(mediaFiles, { fields: [meetingRecordings.mediaId], references: [mediaFiles.id] }),
}));
export const meetingProtocolVersionsRelations = relations(meetingProtocolVersions, ({ one }) => ({
  meeting: one(meetings, { fields: [meetingProtocolVersions.meetingId], references: [meetings.id] }),
}));
export const meetingParticipantsRelations = relations(meetingParticipants, ({ one }) => ({
  meeting: one(meetings, { fields: [meetingParticipants.meetingId], references: [meetings.id] }),
  user: one(users, { fields: [meetingParticipants.userId], references: [users.id] }),
}));
export const callInviteesRelations = relations(callInvitees, ({ one }) => ({
  meeting: one(meetings, { fields: [callInvitees.meetingId], references: [meetings.id] }),
  user: one(users, { fields: [callInvitees.userId], references: [users.id] }),
}));
export const meetingInvitesRelations = relations(meetingInvites, ({ one, many }) => ({
  meeting: one(meetings, { fields: [meetingInvites.meetingId], references: [meetings.id] }),
  creator: one(users, { fields: [meetingInvites.createdBy], references: [users.id] }),
  members: many(communityMembers),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, { fields: [messages.conversationId], references: [conversations.id] }),
  sender: one(users, { fields: [messages.senderId], references: [users.id] }),
}));

// Convenience types
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Community = typeof communities.$inferSelect;
export type NewCommunity = typeof communities.$inferInsert;
export type CommunityMember = typeof communityMembers.$inferSelect;
export type MemberRole = CommunityMember["role"];
export type MemberStatus = CommunityMember["status"];
export type CommunityInvite = typeof communityInvites.$inferSelect;
export type CommunityDomain = typeof communityDomains.$inferSelect;
export type LandingPageVersion = typeof landingPageVersions.$inferSelect;
export type CustomSitePage = typeof sitePages.$inferSelect;
export type MediaFile = typeof mediaFiles.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type ContactRequest = typeof contactRequests.$inferSelect;
export type ContactStatus = ContactRequest["status"];
export type Conversation = typeof conversations.$inferSelect;
export type ConversationMember = typeof conversationMembers.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Workflow = typeof workflows.$inferSelect;
export type WorkflowVersion = typeof workflowVersions.$inferSelect;
export type WorkflowRun = typeof workflowRuns.$inferSelect;
export type WorkflowRunStep = typeof workflowRunSteps.$inferSelect;
export type RunStatus = WorkflowRun["status"];
export type LlmProvider = typeof llmProviders.$inferSelect;
export type LlmModelCapabilityRow = typeof llmModelCapabilities.$inferSelect;
export type AiAgent = typeof aiAgents.$inferSelect;
export type AgentThread = typeof agentThreads.$inferSelect;
export type AgentThreadMode = AgentThread["mode"];
export type AgentThreadCollection = typeof agentThreadCollections.$inferSelect;
export type AgentThreadInstruction = typeof agentThreadInstructions.$inferSelect;
export type AgentMessage = typeof agentMessages.$inferSelect;
export type Question = typeof questions.$inferSelect;
export type QuestionResponse = typeof questionResponses.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type MeetingSpace = typeof meetingSpaces.$inferSelect;
export type Meeting = typeof meetings.$inferSelect;
export type MeetingInvite = typeof meetingInvites.$inferSelect;
export type CallInvitee = typeof callInvitees.$inferSelect;
export type CallInviteSource = (typeof callInviteSourceEnum.enumValues)[number];
export type MeetingKind = Meeting["kind"];
export type MeetingStatus = Meeting["status"];
export type MeetingProtocolVersion = typeof meetingProtocolVersions.$inferSelect;
export type MeetingParticipant = typeof meetingParticipants.$inferSelect;
export type Integration = typeof integrations.$inferSelect;

export type KnowledgeArea = typeof knowledgeAreas.$inferSelect;
export type ContentTemplate = typeof contentTemplates.$inferSelect;
export type ContentTemplateVersion = typeof contentTemplateVersions.$inferSelect;
export type KnowledgeAreaTemplate = typeof knowledgeAreaTemplates.$inferSelect;
export type Content = typeof contents.$inferSelect;
export type CollectionForm = typeof collectionForms.$inferSelect;
export type FormSubmission = typeof formSubmissions.$inferSelect;
export type ContentType = Content["type"];
export type ContentVersion = typeof contentVersions.$inferSelect;
export type ContentEvaluation = typeof contentEvaluations.$inferSelect;
export type EvaluationStatus = ContentEvaluation["status"];
