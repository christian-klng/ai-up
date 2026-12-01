import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiAuth } from "@/server/domain/api-keys";
import { hasScope, type ApiScope } from "@/server/domain/api-keys";
import { getQuestionWithResponses, listQuestions } from "@/server/domain/questions";
import { deleteCapabilityRow, getCapabilityMap, listCapabilityRows, listProviders, upsertCapabilities } from "@/server/llm/providers";
import { CAPABILITY_STALE_DAYS, isCapabilityStale, mergeCapabilities } from "@/server/llm/capabilities";
import { getEditorCatalog } from "@/server/workflows/catalog";
import { validateDefinition } from "@/server/workflows/definitions";
import { startRun } from "@/server/workflows/dispatch";
import { getAction, getTrigger, loadRegistry } from "@/server/workflows/registry";
import { createWorkflow, deleteWorkflow, getRunWithSteps, getWorkflow, listRuns, listWorkflowVersions, listWorkflows, setWorkflowStatus, toDefinition, updateWorkflow, workflowStats } from "@/server/workflows/service";
import { createMeeting, getMeeting, listMeetings, listSpaces, updateMeeting } from "@/server/domain/meetings";
import { getEventsWidgetUrl, getLiveKitConfig } from "@/server/domain/integrations";
import { getMeetingInvite, setInviteEnabled } from "@/server/domain/invites";
import { db } from "@/server/db/client";
import { auditLog } from "@/server/db/schema";
import { ROOT_COMMUNITY_ID, loadCommunity, updateCommunity } from "@/server/domain/communities";
import { getCurrentLandingVersion, isPageEnabled, landingWarnings, listLandingMedia, listLandingVersions, pageEnabledColumn, pageLabel, restoreLandingVersion, saveLandingVersion } from "@/server/domain/landing";
import { createSitePageWithSetup, fixedPageUrl, listSitePages, resolvePage, setSitePageEnabled, updateSitePageSettings, type ResolvedPage, type SitePageError } from "@/server/domain/site-pages";
import { findPostsPageSlug, setCollectionPublic, setContentPublished } from "@/server/domain/posts";
import { canManagePublicPages } from "@/server/auth/session";
import { MAX_CUSTOM_PAGES, RESERVED_PAGE_SLUGS, SITE_PAGE_KINDS } from "@/lib/site-pages";
import { EVENT_TEXT_KEYS, LANDING_ICONS, LANDING_PREVIEWS, POSTS_LAYOUTS, SITE_PAGES, validateLandingDefinition } from "@/lib/landing-schema";
import { getCollectionForm, saveCollectionForm } from "@/server/domain/collection-forms";
import { FORM_CONTACT_MODES, FORM_DAILY_LIMIT_MAX, FORM_SUCCESS_STYLES, FORM_WAIT_SECONDS_MAX, formSettingsSchema, isFormFieldAllowed, type FormSettings } from "@/lib/collection-forms";
import { isAnswerable } from "@/lib/structures/types";
import { addContentVersion, createContent, getAreaById, getAreaBySlug, getContent, listAreas, listContents, type ContentVersionInput } from "@/server/domain/knowledge";
import { buildStructuredVersionInput } from "@/server/domain/structured-entries";
import { importImageFromUrl } from "@/server/media/import-image";
import { env } from "@/server/env";
import { deleteTemplate, getTemplateById, getTemplateBySystemKey, isTemplateAvailableForArea, listAllAssignments, listAvailableTemplates, listTemplates, saveTemplate, setAreaTemplates, setTemplateEvaluation } from "@/server/domain/templates";
import { deleteEvaluationsForTemplate, listContentIdsForTemplate, listEvaluations } from "@/server/domain/evaluation";
import { enqueueEvaluation } from "@/server/workflows/queue";
import { criterionKeyFromTitle, validateEvaluation, MAX_CRITERIA, MAX_CRITERION_INSTRUCTION, MAX_CRITERION_TITLE, type EvaluationCriterion } from "@/lib/structures/evaluation";
import { isSystemTemplateKey } from "@/lib/structures/defaults";
import { validateStructure } from "@/lib/structures/validate";
import { kanbanIntentSchema } from "@/lib/structures/kanban";
import { applyKanbanIntents, findKanbanElement } from "@/server/whiteboards/kanban-intents";
import { REASONING_LEVELS } from "@/server/db/schema";
import { MEETING_DESCRIPTION_MAX } from "@/lib/meetings";
import type { ContentTemplate, KnowledgeArea } from "@/server/db/schema";

/**
 * MCP server for the workflow engine room. One instance per request (stateless transport).
 * All tool names, fields and docs are English. Scopes gate write/trigger operations.
 */
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true as const });

function require(auth: ApiAuth, scope: ApiScope) {
  if (!hasScope(auth, scope)) throw new Error(`API key lacks scope "${scope}"`);
}

async function audit(auth: ApiAuth, action: string, targetId: string | null, details: Record<string, unknown> = {}, targetType = "workflow") {
  await db.insert(auditLog).values({ communityId: auth.community.id, actorId: auth.user.id, action, targetType, targetId, details: { ...details, via: "mcp", apiKeyId: auth.key.id } }).catch(() => {});
}

const MODEL_CAPABILITIES_DOC = `# Model capabilities

What each model can do. Most OpenAI-compatible providers report nothing about themselves
(\`supported_parameters\` is an OpenRouter extension), so without this table the app has to guess:
reasoning stays off and models that cannot call tools cannot be filtered out.

Rows are keyed by **model id alone** and apply to every provider offering that id.

The table is **platform-wide**: every community reads the same entries, so only the installation's
main community may write them. From a sub-community \`set_model_capabilities\` and
\`delete_model_capabilities\` are refused – ask the operator instead of guessing a value.

## Fields

| field | meaning |
|---|---|
| \`modelId\` | exactly as the provider lists it, e.g. \`glm-5.2\` |
| \`tools\` | supports function/tool calling |
| \`structuredOutputs\` | supports \`response_format\` / JSON schema |
| \`vision\` | accepts images |
| \`reasoningLevels\` | accepted levels, in order: ${REASONING_LEVELS.map((l) => `\`${l}\``).join(", ")} |
| \`contextLength\` | context window in tokens |
| \`notes\` | anything a maintainer should know |

## Rules

1. **Leave a field out rather than guess it.** Omitted keeps whatever is stored; \`null\` clears it back
   to "not stated". Not stated is *not* the same as "cannot" – the app then falls back to the provider's
   own metadata and finally to a heuristic. A wrong \`true\` breaks every run with that model.
2. **\`reasoningLevels\` is a list, not a switch.** The accepted levels differ per model: some take
   \`none, high, max\`, others \`none, low, medium, high\`, and a few cannot turn reasoning off at all.
   An empty list \`[]\` means the model has no reasoning knob. Never invent a level that is not documented.
3. **\`source\` is required and should be the vendor's documentation URL.** It is stored with the row and
   shown to the admin, together with \`checkedAt\`.
4. Call \`list_model_capabilities\` first: it also reports which enabled models still have no row.

## Typical maintenance

Read the vendor's model table, then send one \`set_model_capabilities\` call with all models and the
documentation URL as \`source\`. The reply says which rows were created, updated or were already correct.
`;

const WORKFLOW_SCHEMA_DOC = `# AI-Up workflow definition

A workflow = one trigger + an ordered list of steps (actions). Stored as JSON:

{
  "name": "Summarize saved links",
  "description": "optional – shown to members",
  "trigger": { "type": "content.created", "config": { "contentTypes": ["link"], "areaIds": [] } },
  "steps": [
    { "id": "read",    "action": "read_webpage", "config": { "url": "{{ trigger.content.url }}" } },
    { "id": "summary", "action": "llm", "config": { "providerId": "default", "model": "default",
        "systemPrompt": "You are the assistant of {{ app.name }}. Purpose: {{ app.purpose }}",
        "prompt": "Summarize in German:\\n\\n{{ steps.read.output.markdown }}",
        "temperature": 0.3,
        "outputSchema": { "type": "object", "properties": { "summary": { "type": "string" } }, "required": ["summary"] } } },
    { "id": "notify",  "action": "notify_user", "config": { "audience": { "type": "triggerUser", "userIds": [] },
        "title": "Summary ready: {{ trigger.content.title }}", "body": "{{ steps.summary.output.json.summary }}", "href": "{{ trigger.content.href }}" } }
  ]
}

Rules
- step.id: ^[a-z][a-z0-9_]{0,39}$, unique; later steps reference earlier ones via {{ steps.<id>.output.* }}.
- Templates are LiquidJS: {{ trigger.* }}, {{ steps.<id>.output.* }}, {{ app.name }}, {{ app.purpose }}, {{ app.url }}, {{ run.id }}, {{ now }}.
  Filters: default, truncate_chars: N, json, upcase/downcase, plus all Liquid standard filters.
- Optional per step: "name" (label), "condition" (Liquid expression; step runs if it renders truthy), "onError": "stop" | "continue".
- Use list_triggers / list_actions / describe_action for config fields and output variables.
- New workflows are created as draft; call set_workflow_status(id, "active") to enable them.
- question flow: an ask_user step with questionKey "X" + a second workflow with trigger question.answered { questionKey: "X" }.
`;

const PAGES_SCHEMA_DOC = `# AI-Up public site pages (landing, imprint, privacy)

Three public pages share one structured JSON format, per-page versioning and one image pool:
- page "landing" at "/" (when disabled, "/" redirects to login resp. the app home)
- page "imprint" at "/imprint" (404 while disabled)
- page "privacy" at "/privacy" (404 while disabled)
Sections carry copy and structure only. Colors, typography, radius, dark mode and the logo
come from the app theme automatically: write copy, don't style.

{
  "meta": { "title": "optional SEO title (max 70)", "description": "optional SEO description (max 160)" },
  "sections": [
    { "type": "hero", "headline": "…", "subline": "optional", "showLogo": true,
      "primaryCta": { "label": "Join us", "href": "/register" }, "secondaryCta": { "label": "Sign in", "href": "/login" },
      "imageMediaId": "optional uuid" },
    { "type": "features", "title": "optional", "intro": "optional",
      "items": [ { "icon": "sparkles", "title": "…", "text": "…", "preview": "optional, see below" } ] },
    { "type": "hub", "title": "optional", "intro": "optional",
      "center": { "icon": "bot", "label": "max 40" },
      "nodes": [ { "icon": "message-square", "label": "max 40", "text": "optional, max 80", "flow": "in | out | both" } ] },
    { "type": "markdown", "title": "optional", "body": "GFM markdown, max 8000 chars; raw HTML is stripped" },
    { "type": "cta", "headline": "…", "text": "optional", "button": { "label": "…", "href": "/register" } },
    { "type": "faq", "title": "optional", "items": [ { "question": "…", "answer": "…" } ] },
    { "type": "image", "mediaId": "uuid", "alt": "required alt text", "caption": "optional" },
    { "type": "team", "title": "optional", "intro": "optional", "detailsLabel": "optional, max 40",
      "members": [ { "name": "…", "role": "optional", "location": "optional", "mediaId": "optional uuid (portrait)",
        "summary": "optional, max 400", "tags": ["optional, max 6, each max 40"],
        "facts": [ { "label": "Aktuell", "text": "max 400" } ], "links": [ { "label": "LinkedIn", "href": "https://…" } ] } ] },
    { "type": "events", "title": "optional", "intro": "optional", "when": "upcoming | past | all",
      "format": "optional: online | onsite", "limit": 6, "emptyText": "optional, shown when there is nothing to list" },
    { "type": "event", "slug": "slug of one event" },
    { "type": "order-status" },
    { "type": "posts", "title": "optional", "intro": "optional", "collectionId": "uuid", "layout": "cards | list | timeline", "limit": 10, "emptyText": "optional" },
    { "type": "form", "collectionId": "uuid", "display": "inline | button | floating", "title": "optional", "intro": "optional", "buttonLabel": "optional, max 40" }
  ],
  "eventTexts": { "buy": "optional – replaces single texts of the event sections, see below" },
  "footer": { "text": "optional", "links": [ { "label": "Impressum", "href": "https://…" } ] }
}

Rules
- 1–15 sections; landing typically: hero first, then features/markdown, a cta, faq, footer.
  Imprint/privacy pages are usually just markdown sections (plus a minimal footer).
- hrefs: internal path ("/register", "/login", "/imprint", "/privacy") or https:// URL. No other protocols.
  Signed-in visitors do not see hero buttons to /login or /register, nor a cta section with such a button.
- hub: a central icon with 3–8 satellite nodes (placed clockwise from the top), each connected to the
  center by a spoke, plus a card beside the diagram. A calm tour lights up one node after the other
  (pointing at or tapping a node holds it): its spoke shows a data stream – flow "in" toward the center
  (default), "out" away from it, "both" in two lanes – and the card shows its label and text. Keep
  labels to 1–2 words (they sit around the diagram); the text is one short sentence for the card.
- feature and hub icons – allowed values: ${LANDING_ICONS.join(", ")}.
- feature "preview" (optional) replaces the icon with a small built-in mockup of a content template:
  ${LANDING_PREVIEWS.join(", ")}. The mockups are drawn from the theme with placeholder lines (no
  words), so they work in every language. Use them for a section that presents the templates; give
  either all items of a section a preview or none, so the cards line up.
- team: one card per person (1–6) – portrait, name, role, a short summary, focus tags and links are
  always visible; "facts" (label + text, max 8) sit in a collapsible block below, headed by
  "detailsLabel" (defaults to the app's "Background" label). Keep facts to one or two sentences each;
  use one team section for the whole team instead of image + faq pairs. Portraits are square-cropped.
- images (also team portraits): mediaId must reference a media file with purpose "landing" – one shared pool for all pages
  (admin uploads them under Admin → Web pages, or use list_page_media). Other purposes are not public.
- German sites typically need imprint + privacy pages; link them from the landing footer
  (footer.links → "/imprint", "/privacy").

Events (seminars and workshops with ticket sales)
- The events themselves – titles, dates, prices, tickets, pictures – live in a separate event service
  and are maintained there, never in a page. A page only says where they appear. Whether a service is
  connected is part of the current app context below; without one these sections stay invisible.
- "events": cards of all matching events, newest data on every visit. A click on a card opens a dialog
  with description, tickets and the button that leads to the payment. "when" defaults to "upcoming";
  "format" narrows to online or onsite (hybrid events match both); "limit" caps the number of cards.
  Use "title"/"intro" for the heading above the list – the cards bring their own texts.
- "event": one event with description and tickets directly in the page, without a dialog. Takes the
  slug of the event as the event service reports it (e.g. "2026-11-06-lovable-erste-app").
- "order-status": confirmation after a purchase. It is only visible to buyers returning from the
  payment (the address then carries "?session_id=…") and invisible to everyone else, so it can sit on
  any page – put it FIRST on the page the event service sends buyers back to (its checkout success
  address), usually the landing page. Without it buyers return to a page that says nothing about
  their purchase.
- Link straight to one event with the href "/#event/<slug>" (e.g. from a hero or cta button): it opens
  the dialog of that event. The target page needs an "events" section.
- "eventTexts" (optional, top level) replaces single texts in all event sections of the page. Keys:
  ${EVENT_TEXT_KEYS.join(", ")}. "priceFrom" must keep the placeholder "{price}". Everything else keeps the
  wording of the event service. Use the same texts on every page that shows event sections.
- Do not describe events by hand in markdown or features sections – dates and prices would go stale.
Custom pages (up to ${MAX_CUSTOM_PAGES} per community, on top of landing, imprint and privacy)
- Each custom page lives at "/<slug>" and uses the same format, versioning and image pool. list_pages shows
  all pages; create_page makes a new one (switched off, kind blank | features | blog | changelog),
  update_page_settings changes title, slug, navigation flag and order. Deleting is only possible in the
  admin UI. Every tool taking "page" accepts "landing", "imprint", "privacy" or a custom page's slug.
- Slugs: lowercase letters, digits and single hyphens; addresses the app uses itself are reserved:
  ${[...RESERVED_PAGE_SLUGS].join(", ")}.
- Pages with showInNav appear as links in the header of all public pages (in admin order). Footer links
  are part of each definition – link custom pages there as "/<slug>". Warnings report links to pages that
  are missing or switched off.

Posts (blog, changelog)
- A "posts" section lists the published entries of one collection, newest first: layout "cards" (title,
  date, teaser, cover image – a blog), "list" (title and date), "timeline" (date beside the full text – a
  changelog). "limit" is the page size; older posts follow on "?page=2". Each post has its own page at
  "/<page slug>/<post slug>", and every page with posts has an RSS feed at "/<page slug>/feed.xml".
- Two keys must turn before anything is public: the collection is cleared for public pages
  (set_collection_public, or the globe button under Admin → Collections) and an admin published the entry
  (set_entry_published, or "Publish" on the entry). Write posts as entries with create_entry/update_entry
  (resource aiup://docs/collections); published entries show their current version immediately.
- A post page reads the entry as an article: the first image element becomes the cover, text elements
  appear without their label, lists and boards keep it. Template intros and info texts are left out.
- create_page with kind "blog" or "changelog" sets all of this up: a public collection, a template
  (cover, teaser, text resp. summary and changes) and the posts section.
- posts layouts: ${POSTS_LAYOUTS.join(", ")}.

Forms (ideas, feature requests, support questions from outside)
- A "form" section shows the public form of one collection – its "external channel", through which
  people without an account send in entries. The section only names the collection (collectionId from
  list_collections); which fields the form asks, its texts and its success message are set up by an admin
  under Admin → Collections → "External channel", and the form must be switched on there. Without an
  open form the section stays invisible (validate_page and update_page warn about it).
- display: "inline" puts the form into the page, "button" shows heading, text and a button that opens it
  in a dialog, "floating" pins a button to the bottom right corner of the page (title/intro then only
  appear in the dialog). title and intro replace the form's own heading and introduction; buttonLabel is
  for "button" and "floating" and falls back to the title.
- One floating form per page is enough – several would sit on top of each other.
- Pages are monolingual – write them in the community's language (see current app context below).
- Every update creates a new version per page (traceable, restorable). Validate first with validate_page.
- A page only goes public when the admin (or set_page_enabled) turns it on; each page has its own flag.
`;

const COLLECTIONS_DOC = `# AI-Up collections, templates and entries

Collections ("Sammlungen") are admin-created content categories. Entries are created from
**templates** ("Vorlagen"): standalone, versioned form definitions administered separately and
assigned per collection. A collection with NO assigned templates offers the four seeded system
templates (systemKey "text", "image", "link", "video" – not editable or deletable). Every entry
stores a full snapshot of its template definition, so template changes never break entries.

## Layouts

Each collection has a member-view layout: "grid" (default), "compact" (smaller grid), "list",
"blog" (single-column feed) or "folder" (desktop-style icon grid), and a sort mode for its entries: "updated" (default, last edited
first), "newest", "oldest", "title" or "votes" (most upvoted first; pinned entries always come first). list_collections
reports both read-only – admins set them in the app under Admin → Collections; there is
deliberately no MCP tool to create or modify collections.

## Voting

A collection with votingEnabled works as an idea board: every member can upvote each entry
once (and withdraw the vote). list_entries and get_entry report \`votes\`. Votes are cast by
members in the app only – there is no MCP tool to vote. The workflow trigger content.voted fires
on added votes (optionally only at a vote threshold).

## Template definition

{
  "formatVersion": 1,
  "intro": "optional markdown shown above the form and in every entry",
  "elements": [ /* 1..100 elements, see below */ ]
}

Every element: { "key": "^[a-z][a-z0-9_]{0,39}$ (unique)", "type": "…", "label": "…",
"help": "optional", "required": true|false, "showIf": optional (see below) }.

Element types and their extra config:
- "info":     { "body": "markdown, shown as explanation – collects no answer" }
- "text":     { "placeholder"?, "maxLength"? }               → answer: string
- "textarea": { "placeholder"?, "maxLength"? }               → answer: string
- "markdown": { "placeholder"?, "maxLength"?, "multiple"? }  → answer: string (long markdown body,
              rendered verbatim without a heading). With "multiple": true the element is an
              accordion list of sections → answer: [{ "title": "…", "body": "…" }] (both required
              per section; members can add, remove and reorder sections; rendered as "## title" blocks)
- "select":   { "options": ["…"], "placeholder"? }           → answer: one of options
- "chips":    { "options": ["…"], "minSelected"?, "maxSelected"? } → answer: string[] (subset of options)
- "checkbox": {}                                             → answer: boolean
- "qa":       { "questionLabel"?, "answerLabel"?, "minPairs"?, "maxPairs"? }
              → answer: [{ "question": "…", "answer": "…" }]
- "process":  { "seed": <graph> } – an editable branching process diagram. Graph shape:
              { "nodes": [{ "id", "label", "description"?, "kind": "start"|"step"|"decision"|"end", "x", "y" }],
                "edges": [{ "id", "from", "to", "condition"? }] }
              → answer: a full graph (members start from a copy of the seed). Exactly one start node;
              x/y are layout coordinates (~90px vertical spacing works well).
- "whiteboard": { "seed"?: <board>, "collaborative"?: boolean } – a free canvas (Miro-like) for
              brainstorming. Board shape: { "items": [{ "id": "^[A-Za-z0-9_-]{1,40}$", "kind":
              "sticky"|"text"|"shape"|"image", "x"?, "y"?, "w"?, "h"?, "z"?, "text"?: "plain text ≤2000",
              "color"?: "yellow"|"orange"|"green"|"blue"|"purple"|"pink"|"gray"|"white",
              "shape"?: "rect"|"ellipse", "fontSize"?: "s"|"m"|"l"|"xl",
              "mediaId"?|"url"? (image items only, exactly one), "alt"?, "locked"?: true }] } (≤500 items).
              → answer: the full board. Omitted x/y/w/h are laid out by the server in a grid below the
              existing content – only give coordinates when the layout matters. A "shape" works as a
              group: every item whose centre lies inside it is listed under the shape's text in the
              markdown. "locked" items are template scaffolding (seed only, e.g. SWOT quadrants as
              locked shapes): members cannot move or delete them, and locked items in answers are
              ignored. Authorship ("createdBy") is set by the server. "collaborative" (default true)
              lets every active member edit the board live, not only the entry's author.
- "kanban":   { "seed": <board>, "lockColumns"?: boolean, "collaborative"?: boolean } – a Trello-like
              board for planning (e.g. requirements). Board shape: { "columns": [{ "id"?, "title" (≤100),
              "cards"?: [{ "id"?, "title" (≤200), "description"?: "markdown ≤5000", "color"?:
              "red"|"orange"|"yellow"|"green"|"blue"|"purple"|"brown"|"gray" }] }] } – 1–20 columns,
              ≤500 cards; order = array order. Ids ("^[A-Za-z0-9_-]{1,40}$", unique across columns
              and cards) may be omitted – the server assigns them; keep existing ids when you send a
              board back. The seed needs at least one column (typical: to do / in progress / done).
              → answer: the full board; required = at least one card. "lockColumns": the template alone
              defines the columns – members only move and edit cards, and cards of columns the template
              no longer has land in the first column. "collaborative" (default true) lets every active
              member edit the board live on the entry page. Markdown: one "###" heading per column,
              cards as a list, colours as coloured-circle emoji. To change a stored board step by step,
              use update_board instead of sending the whole board with update_entry.
- "image":    {} → answer: { "mediaId"?: uuid, "url"?: "https://…", "alt"?: "…" } – exactly one of
              mediaId (uploaded file) or url. The server verifies uploads and public URLs.
- "link":     {} → answer: { "url": "https://…" } – the server fetches an Open Graph preview.
- "video":    {} → answer: { "mediaId"?: uuid, "url"?: "https://…" } – exactly one; URLs support
              YouTube, Vimeo and direct video files.

showIf makes an element conditional on an EARLIER answerable element – exactly one operator:
- { "key": "other_key", "equals": "value" }   (text/textarea/select; boolean for checkbox)
- { "key": "chips_key", "includes": "value" } (chips membership)
- { "key": "other_key", "notEmpty": true }    (any answered value)

## Entries

- create_entry: pass "template" (template id or systemKey) plus "answers" keyed by element key
  (call get_template first). The template must be available in the target collection – assigned
  there, or a system template in a collection without assignments. Shortcut for simple content:
  type "markdown" (+body) or "link" (+url, optional body as note) maps to the system templates
  and skips the availability check (meant for automation).
- The server validates answers, enriches media/link answers (previews, embed ids), renders
  deterministic markdown (process graphs as a mermaid flowchart plus a text outline, whiteboards
  as an outline grouped by boxes) and stores
  answers + a full snapshot of the definition with the entry. Edits validate against the entry's
  own snapshot; pass upgrade=true on update_entry to re-snapshot to the template's current
  version (answers are then validated against the NEW definition).
- Entries are versioned append-only; every update creates a new version with an optional changeNote.
- update_board changes one kanban board by intents – addCard, updateCard, moveCard, deleteCard,
  addColumn, renameColumn, moveColumn, deleteColumn – referencing cards and columns by id or unique
  title, with 0-based positions. Skipped intents are reported, the rest apply. Only empty columns can
  be deleted (never the last one). If members are on the board right now, the change reaches their
  screens immediately and is saved with their session; the answer then says live: true.
- Optional entry image ("Eintrag-Bild", distinct from image *elements* inside templates): pass
  "image" on create_entry/update_entry with exactly one of mediaId (an already uploaded image)
  or url (a public http(s) image URL, imported server-side). It is shown at the top of the entry
  and as the preview in the collection views, and is versioned with the entry. update_entry keeps
  the current image unless "image" is passed; { "remove": true } clears it.
- Write labels, options and content in the community's language (see context below).
- save_template creates a new template version; entries keep their snapshot until upgraded
  (name, icon and evaluation criteria live outside the snapshot – changing only those keeps the version).
- set_collection_templates assigns templates to a collection (empty list = system templates).

## Evaluation criteria

A template can carry qualitative criteria that an LLM checks against every entry after each save
(one call per criterion, verdict pass/fail plus a short reason, shown to members on the entry):

{ "providerId": "default | <llm provider id>", "model": "default | <model id>",
  "criteria": [ { "key": "^[a-z][a-z0-9_]{0,39}$", "title": "1–3 words", "instruction": "what to check" } ] }

- Criteria are NOT snapshotted with the entry: the current criteria always win, so a change applies
  to every entry of the template. Existing verdicts stay until the entry is saved again or re-checked
  (set_template_evaluation with recheck=true).
- "key" may be omitted on write – it is then derived from the title. Keep keys stable when renaming a
  title, otherwise the stored verdicts of that criterion are dropped.
- Write titles and instructions in the community's language; an empty criteria list switches the check off.
- save_template carries the evaluation for custom templates; set_template_evaluation also works for the
  system templates (their definition is seed-managed, their criteria are not).
- get_entry returns the stored verdicts of the entry's current version.

## Public posts (blog, changelog)

A collection with publicOnSite (list_collections) feeds the posts sections of public pages – see resource
aiup://docs/pages. Its entries stay members-only until published one by one:

- set_collection_public (scope landing:write) clears or withdraws the whole collection.
- set_entry_published (scope knowledge:write) publishes or withdraws one entry. Published entries are
  readable without sign-in, including the uploads they show; edits appear immediately. The address slug
  is made from the title at the first publish and kept afterwards. publishedAt (optional, not in the
  future) sets the date the post shows and is sorted by – use it for past releases or imported articles.
- list_entries/get_entry report publishedAt; get_entry also the public address (publicUrl).
- Members may write into a public collection – nothing of theirs is public until an admin publishes it.

## External channel (public form of a collection)

A collection can open a channel to the outside: **one** public form through which people without an
account send in entries – ideas, feature requests, support questions. This is the opposite direction of
publishing: nothing becomes readable from outside, but anyone with the link can write.

- get_collection_form (scope knowledge:read) returns the settings, the public address, the submission
  count, the templates the collection offers with their fields, and ready-made embed code.
- update_collection_form (scope knowledge:write) sets what the form asks and says. Merge semantics:
  a field you leave out keeps its value. It never switches the form on or off.
- set_collection_form_enabled (scope **knowledge:forms**, deliberately its own) opens or closes the
  form. The address stays the same across toggles. Opening needs a template and at least one field a
  person can fill in.

Settings:
- templateId: one of the collection's templates (get_collection_form lists them). fieldKeys: the element
  keys shown to outsiders – only types text, textarea, select, chips, checkbox, link, markdown (not
  multiple), image and info are possible; boards, process graphs, qa and video never appear. Everything
  not listed stays internal: the team or a workflow fills it in later, and an internal field may be
  required for members without blocking outsiders. A field whose showIf depends on an internal field
  never shows. Changing templateId without fieldKeys selects every possible field.
- Every submission also asks for a title (label: texts.titleLabel) – entries need one.
- contact: "off" | "optional" | "required" – built-in name and e-mail fields. Contact details are stored
  apart from the entry (never in its text, the search or an agent's context); only admins see them, on
  the entry page. Do not add name/e-mail elements to the template instead.
- mailReply: lets workflows mail the sender (action reply_to_submitter); the form then shows a consent
  box. Needs contact other than "off".
- texts: { title, intro (Markdown), submitLabel, titleLabel } – empty strings fall back to the
  collection name resp. the translated defaults.
- success: { style: "plain" | "card" | "celebrate", title, body (Markdown), allowAnother, redirectUrl
  (https or null), waitForWorkflow, waitSeconds (5–${FORM_WAIT_SECONDS_MAX}) }. With waitForWorkflow the form waits for a
  workflow's respond_to_submission and falls back to this static message when nothing arrives in time.
- dailyLimit (1–${FORM_DAILY_LIMIT_MAX}): submissions accepted per day, the cap on what a flood can cost.

Entries from outside have no author, are marked "external", get no LLM evaluation and no link
previews. Content triggers ignore them unless includeExternalOrigin is set; build automation on the
trigger form.submitted instead (list_triggers), with the actions respond_to_submission, update_entry
and reply_to_submitter (list_actions).

To show the form: link to its address, embed it on other websites with the code from
get_collection_form, or put a "form" section on one of the community's own pages (aiup://docs/pages).
`;

/** Current templates and collections appended to the doc so the calling LLM knows ids, slugs and versions. */
const MEETINGS_DOC = `# AI-Up meetings and invite links

Meetings live in **meeting spaces** (created by admins in the UI only – there is no create_space tool).
Every meeting belongs to exactly one space; the app URL is /meetings/<spaceSlug>/<meetingId>.

## Meeting fields
- \`kind\`: new meetings are always \`video\` (a call inside the app; for audio only, participants keep their
  camera off). \`protocol\` (markdown minutes only) and \`audio\` exist on older meetings only; update_meeting can
  turn them into \`video\` while they are still scheduled. Calls need the LiveKit integration – the context below
  says whether it is enabled; without it, meetings can still be planned, the call starts once it is set up.
- \`title\`, optional \`description\` (Markdown, max 10000 chars: paragraphs, \`##\`/\`###\` headings, bold/italic, lists, quotes, links – e.g. a short agenda and who it is for; no raw HTML), optional \`startsAt\` (ISO 8601 with timezone, e.g. 2026-10-01T18:00:00+02:00).
  Without a date the meeting is an **open room**: members can enter it any time, and after each call it goes
  back to \`scheduled\` instead of \`ended\` (meeting.ended still fires). update_meeting with \`startsAt: null\`
  removes a date (an ended meeting is reopened); setting a date makes it a regular one-off meeting again.
- \`recordingEnabled\` (audio recording of the call; default off). Protocol meetings never record.
- \`status\` is managed by the app (\`scheduled\` → \`live\` → \`ended\`, open rooms \`live\` → \`scheduled\`) and cannot be set here.
- The API key's owner becomes host and creator of meetings created here.
- \`coverUrl\`: optional cover image (set with set_meeting_cover). Shown on the meeting page and used as the
  social preview (OpenGraph) of the invite link – **1200×630 px** is the ideal size; other sizes work but
  get cropped by social networks. Useful for seminars and workshops.

## Invite link (scope meetings:invite)
Each meeting has exactly one invite link, off by default. While it is **enabled**, anyone with the URL can
register with name and e-mail and is activated immediately – no admin approval. The account remembers the
meeting it came through. Switching the link off keeps the URL (re-enabling makes the same URL work again)
and keeps members who already registered. Handle the URL like a credential: it creates active accounts.
`;

async function meetingsContext(cid: string): Promise<string> {
  const [spaces, lk, community] = await Promise.all([listSpaces(cid), getLiveKitConfig(), loadCommunity(cid)]);
  return [
    "## Current context",
    `- Community: ${community?.name ?? "?"} – the spaces and meetings below are its own`,
    "- The call server is shared by every community on this installation and configured by the operator",
    `- Calls available: ${lk?.enabled ? "yes" : "no – meetings can be planned, calls start once the operator sets up LiveKit"}`,
    `- App URL: ${env.APP_URL}`,
    "- Meeting spaces:",
    ...spaces.map((s) => `  - ${s.name} (id ${s.id}, slug ${s.slug}, ${s.meetingCount} meetings): ${s.purpose}`),
  ].join("\n");
}

async function collectionsContext(cid: string): Promise<string> {
  const [community, areas, templates, assignments] = await Promise.all([loadCommunity(cid), listAreas(cid), listTemplates(cid), listAllAssignments(cid)]);
  const templateLines = templates.map((t) => `- ${t.name} (id ${t.id}${t.systemKey ? `, systemKey "${t.systemKey}"` : ""}, v${t.version}${t.isSystem ? ", system" : ""})`);
  const areaLines = areas.map((a) => {
    const assigned = assignments.get(a.id);
    const tpl = assigned?.length ? `templates: ${assigned.map((x) => x.name).join(", ")}` : "templates: system defaults";
    return `- ${a.name} (id ${a.id}, slug "${a.slug}", layout ${a.layout}, sort ${a.sortMode}, ${a.contentCount} entries, ${tpl}): ${a.purpose.slice(0, 200)}`;
  });
  return [
    `## Community "${community?.name ?? "?"}"`,
    `Everything below belongs to this community. Language: ${community?.defaultLocale ?? "de"}. Purpose: ${community?.purpose?.slice(0, 300) ?? "(none)"}`,
    "## Current templates",
    ...(templateLines.length ? templateLines : ["(none)"]),
    "Templates marked *system* are shared by every community: usable everywhere, editable only by the operator.",
    "## Current collections",
    ...(areaLines.length ? areaLines : ["(no collections yet)"]),
  ].join("\n");
}

/** Current app context appended to the pages doc so the calling LLM knows name, purpose and theme. */
async function pagesContext(cid: string): Promise<string> {
  const [settings, eventsUrl] = await Promise.all([loadCommunity(cid), getEventsWidgetUrl(cid)]);
  if (!settings) return "## Current app context\n- community not found";
  const custom = await listSitePages(cid);
  const perPage = await Promise.all([
    ...SITE_PAGES.map(async (page) => {
      const current = await getCurrentLandingVersion(cid, page);
      return `- page "${page}" (${fixedPageUrl(page)}): enabled ${isPageEnabled(settings, page)}, current version ${current?.version ?? "none (no content yet)"}`;
    }),
    ...custom.map(async (p) => {
      const current = await getCurrentLandingVersion(cid, { sitePageId: p.id });
      return `- custom page "${p.slug}" (/${p.slug}, title "${p.title}"): enabled ${p.enabled}, in navigation ${p.showInNav}, current version ${current?.version ?? "none"}`;
    }),
  ]);
  return [
    "## Current app context",
    `- name: ${settings.name}`,
    `- tagline: ${settings.tagline ?? "(none)"}`,
    `- purpose: ${settings.purpose ? settings.purpose.slice(0, 600) : "(none)"}`,
    `- theme: primaryColor ${settings.theme.primaryColor}, mode ${settings.theme.mode}, radius ${settings.theme.radius}rem`,
    `- logo uploaded: ${settings.logoMediaId ? "yes" : "no"}`,
    `- default locale: ${settings.defaultLocale}`,
    `- event service: ${eventsUrl ? `connected (${eventsUrl}) – event sections are available` : "not connected – event sections stay invisible (the operator connects one under Admin → Integrations)"}`,
    `- custom pages: ${custom.length} of ${MAX_CUSTOM_PAGES} used`,
    ...perPage,
  ].join("\n");
}

export async function buildMcpServer(auth: ApiAuth): Promise<McpServer> {
  // Every tool acts inside the community the key was created for – there is no way to address
  // another one (see docs/communities.md §1.11).
  const cid = auth.community.id;
  /**
   * Some data is shared by every community (the model capability table) and therefore belongs to the
   * operator. A key from a sub-community may read it but never change it.
   */
  const requireRoot = (scope: ApiScope) => {
    require(auth, scope);
    if (cid !== ROOT_COMMUNITY_ID) throw new Error("This is maintained platform-wide and can only be changed from the main community.");
  };
  await loadRegistry();
  const server = new McpServer(
    { name: "ai-up", version: "0.1.0" },
    {
      instructions:
        `This key acts in the community "${auth.community.name}" (slug ${auth.community.slug}${cid === ROOT_COMMUNITY_ID ? ", the installation's main community" : ""}). ` +
        "Everything you list, read or change belongs to it; other communities on this installation are invisible and unreachable from here. " +
        (cid === ROOT_COMMUNITY_ID
          ? ""
          : "Two things belong to the operator rather than to this community and are read-only here: the integrations (call server, recording storage) and the platform-wide model capability table. ") +
        "AI-Up workflow engine room. Use list_triggers/list_actions first, then create_workflow/update_workflow. Read resource aiup://docs/workflow-schema for the definition format. Also manages the public site pages (landing, imprint, privacy): read resource aiup://docs/pages first, then get_page / validate_page / update_page. Model capabilities (what each LLM model can do): read resource aiup://docs/model-capabilities first, then list_model_capabilities / set_model_capabilities. Content collections (templates + entries): read resource aiup://docs/collections first, then list_collections / list_templates / get_template / save_template / set_template_evaluation / set_collection_templates / create_entry / update_entry / update_board. A collection's public form for people outside (ideas, feature requests, support): get_collection_form / update_collection_form / set_collection_form_enabled. Meetings: read resource aiup://docs/meetings first, then list_meeting_spaces / list_meetings / create_meeting / update_meeting / set_meeting_cover / set_meeting_invite.",
    },
  );

  server.registerResource("workflow-schema", "aiup://docs/workflow-schema", { title: "Workflow definition format", description: "How workflow JSON definitions are structured, with templates and rules.", mimeType: "text/markdown" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: WORKFLOW_SCHEMA_DOC }],
  }));

  server.registerResource(
    "pages",
    "aiup://docs/pages",
    { title: "Site pages format & design rules", description: "Section schema, design rules and the current app context (name, purpose, theme) for the public pages: landing, imprint, privacy.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: `${PAGES_SCHEMA_DOC}\n${await pagesContext(cid)}` }] }),
  );

  server.registerResource(
    "model-capabilities",
    "aiup://docs/model-capabilities",
    { title: "Model capabilities format", description: "How to record what each LLM model can do (tools, reasoning levels, context) and the rules for maintaining it.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: MODEL_CAPABILITIES_DOC }] }),
  );

  server.registerResource(
    "collections",
    "aiup://docs/collections",
    { title: "Collections, templates & entries", description: "Template definition format, answer shapes and rules for content collections, plus the current templates and collections.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: `${COLLECTIONS_DOC}\n${await collectionsContext(cid)}` }] }),
  );

  server.registerResource(
    "meetings",
    "aiup://docs/meetings",
    { title: "Meetings & invite links", description: "Meeting fields, rules for invite links and the current meeting spaces.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: `${MEETINGS_DOC}\n${await meetingsContext(cid)}` }] }),
  );

  // ---- catalog -------------------------------------------------------------
  server.registerTool("list_triggers", { title: "Workflows - List triggers", description: "All trigger types with config fields, payload variables and a sample payload.", inputSchema: {} }, async () => {
    const c = await getEditorCatalog(cid);
    return text(c.triggers.map((t) => ({ type: t.type, name: t.labels.name.en, description: t.labels.description.en, doc: t.doc, fields: t.fields.map(fieldDoc), payload: t.payloadDoc, samplePayload: t.samplePayload })));
  });
  server.registerTool("list_actions", { title: "Workflows - List actions", description: "All action types with config fields and output variables.", inputSchema: {} }, async () => {
    const c = await getEditorCatalog(cid);
    return text(c.actions.map((a) => ({ type: a.type, name: a.labels.name.en, description: a.labels.description.en, doc: a.doc, fields: a.fields.map(fieldDoc), output: a.outputDoc })));
  });
  server.registerTool(
    "describe_action",
    { title: "Workflows - Describe action", description: "Detailed config documentation for one action type. For `llm`, pass providerId/model to get the options that model supports.", inputSchema: { type: z.string().describe("action type, e.g. llm"), providerId: z.string().optional(), model: z.string().optional() } },
    async ({ type, providerId, model }) => {
      const a = getAction(type);
      if (!a) return fail(`unknown action "${type}"`);
      const base = { type: a.type, doc: a.doc, fields: a.fields.map(fieldDoc), output: a.outputDoc, timeoutMs: a.timeoutMs, templateKeys: a.templateKeys };
      if (type === "llm") {
        const [providers, capsMap] = await Promise.all([listProviders(cid), getCapabilityMap()]);
        const p = providerId && providerId !== "default" ? providers.find((x) => x.id === providerId) : (providers.find((x) => x.isDefault) ?? providers[0]);
        if (!p) return text({ ...base, note: "No LLM provider configured yet (Admin → LLM)." });
        const m = model && model !== "default" ? model : p.defaultModel;
        const info = p.availableModels.find((x) => x.id === m);
        const caps = mergeCapabilities(m ? capsMap.get(m) : undefined, info, p.kind);
        return text({ ...base, provider: { id: p.id, name: p.name, kind: p.kind, defaultModel: p.defaultModel, enabledModels: p.enabledModels }, model: m, capabilities: caps, modelInfo: info ?? null });
      }
      return text(base);
    },
  );
  server.registerTool("describe_trigger", { title: "Workflows - Describe trigger", description: "Detailed documentation for one trigger type.", inputSchema: { type: z.string() } }, async ({ type }) => {
    const t = getTrigger(type);
    if (!t) return fail(`unknown trigger "${type}"`);
    return text({ type: t.type, doc: t.doc, fields: t.fields.map(fieldDoc), payload: t.payloadDoc, samplePayload: t.samplePayload });
  });

  // ---- LLM ------------------------------------------------------------------
  server.registerTool("list_llm_providers", { title: "LLM - List providers", description: "Configured OpenAI-compatible providers with enabled models (no secrets).", inputSchema: {} }, async () => {
    require(auth, "llm:read");
    const providers = await listProviders(cid);
    return text(providers.map((p) => ({ id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl, isDefault: p.isDefault, defaultModel: p.defaultModel, enabledModels: p.enabledModels, hasApiKey: p.hasApiKey })));
  });
  server.registerTool("list_llm_models", { title: "LLM - List models", description: "Models of a provider (enabled ones first) with capabilities.", inputSchema: { providerId: z.string().optional().describe("omit for the default provider"), onlyEnabled: z.boolean().optional() } }, async ({ providerId, onlyEnabled }) => {
    require(auth, "llm:read");
    const providers = await listProviders(cid);
    const p = providerId && providerId !== "default" ? providers.find((x) => x.id === providerId) : (providers.find((x) => x.isDefault) ?? providers[0]);
    if (!p) return fail("provider not found");
    const capsMap = await getCapabilityMap();
    const models = p.availableModels
      .filter((m) => !onlyEnabled || p.enabledModels.includes(m.id))
      .map((m) => ({ ...m, enabled: p.enabledModels.includes(m.id), capabilities: mergeCapabilities(capsMap.get(m.id), m, p.kind) }));
    return text({ provider: p.name, defaultModel: p.defaultModel, models });
  });

  server.registerTool(
    "list_model_capabilities",
    {
      title: "LLM - List model capabilities",
      description:
        "The admin-maintained capability table (tools, reasoning levels, structured outputs, context), the enabled models that still have no entry, and which entries are stale. Read resource aiup://docs/model-capabilities for the format and rules.",
      inputSchema: { providerId: z.string().optional().describe("restrict the missing list to one provider; omit for all") },
    },
    async ({ providerId }) => {
      require(auth, "llm:read");
      const [rows, providers] = await Promise.all([listCapabilityRows(), listProviders(cid)]);
      const known = new Set(rows.map((r) => r.modelId));
      const scoped = providerId && providerId !== "default" ? providers.filter((p) => p.id === providerId) : providers;
      const missing: { modelId: string; provider: string }[] = [];
      for (const p of scoped) {
        for (const id of p.enabledModels) if (!known.has(id) && !missing.some((m) => m.modelId === id)) missing.push({ modelId: id, provider: p.name });
      }
      const stale = rows.filter((r) => isCapabilityStale(r.checkedAt));
      return text({
        rows: rows.map((r) => ({
          modelId: r.modelId,
          tools: r.tools,
          structuredOutputs: r.structuredOutputs,
          vision: r.vision,
          reasoningLevels: r.reasoningLevels,
          contextLength: r.contextLength,
          notes: r.notes,
          source: r.source,
          checkedAt: r.checkedAt,
          stale: isCapabilityStale(r.checkedAt),
        })),
        missing,
        staleAfterDays: CAPABILITY_STALE_DAYS,
        hint: [
          missing.length ? `${missing.length} enabled model(s) have no entry yet – the app is guessing for them.` : "Every enabled model has an entry.",
          stale.length ? `${stale.length} entry/entries are older than ${CAPABILITY_STALE_DAYS} days and should be re-checked against the vendor's documentation: ${stale.map((r) => r.modelId).join(", ")}.` : null,
        ]
          .filter(Boolean)
          .join(" "),
      });
    },
  );

  const capabilityModel = z.object({
    modelId: z.string().trim().min(1).describe("exactly as the provider lists it"),
    tools: z.boolean().nullable().optional().describe("omit to keep the stored value, null to clear it"),
    structuredOutputs: z.boolean().nullable().optional(),
    vision: z.boolean().nullable().optional(),
    reasoningLevels: z.array(z.enum(REASONING_LEVELS)).nullable().optional().describe("accepted levels; [] = the model has no reasoning knob"),
    contextLength: z.number().int().positive().nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  });

  server.registerTool(
    "set_model_capabilities",
    {
      title: "LLM - Set model capabilities",
      description:
        "Records what models can do. Merge semantics: an omitted field keeps the stored value, null clears it. `source` must be the documentation the entries come from. Never guess a capability – a wrong `true` breaks every run with that model. Read resource aiup://docs/model-capabilities first.",
      inputSchema: {
        source: z.string().trim().min(3).max(500).describe("where the information comes from, usually the vendor's documentation URL"),
        models: z.array(capabilityModel).min(1).max(100),
      },
    },
    async ({ source, models }) => {
      requireRoot("llm:write");
      const results = await upsertCapabilities(models, source, auth.user.id);
      const counts = { created: 0, updated: 0, unchanged: 0 };
      for (const r of results) counts[r.result]++;
      await audit(auth, "llm.capabilities.updated", null, { source, counts, models: models.map((m) => m.modelId) }, "llm_model_capabilities");
      return text({ ...counts, results });
    },
  );

  server.registerTool(
    "delete_model_capabilities",
    { title: "LLM - Delete model capabilities", description: "Removes one model's entry (e.g. the model was discontinued). The app falls back to guessing for it again; re-adding is the only undo.", inputSchema: { modelId: z.string().trim().min(1) } },
    async ({ modelId }) => {
      requireRoot("llm:write");
      const removed = await deleteCapabilityRow(modelId);
      if (!removed) return fail(`no entry for model "${modelId}"`);
      await audit(auth, "llm.capabilities.deleted", null, { modelId }, "llm_model_capabilities");
      return text({ modelId, deleted: true });
    },
  );

  // ---- workflows ------------------------------------------------------------
  server.registerTool("list_workflows", { title: "Workflows - List workflows", description: "All workflows with status, trigger, step count and run stats.", inputSchema: { status: z.enum(["draft", "active", "paused"]).optional() } }, async ({ status }) => {
    require(auth, "workflows:read");
    const items = await listWorkflows(cid);
    return text(items.filter((w) => !status || w.status === status).map((w) => ({ id: w.id, name: w.name, description: w.description, status: w.status, version: w.version, trigger: w.trigger, steps: w.steps.map((s) => ({ id: s.id, action: s.action })), runCount: w.runCount, successCount: w.successCount, lastRunAt: w.lastRunAt, lastRunStatus: w.lastRunStatus, updatedAt: w.updatedAt })));
  });
  server.registerTool("get_workflow", { title: "Workflows - Get workflow", description: "Full definition of a workflow (trigger + steps with configs) plus version history.", inputSchema: { id: z.string().uuid() } }, async ({ id }) => {
    require(auth, "workflows:read");
    const w = await getWorkflow(cid, id);
    if (!w) return fail("workflow not found");
    const versions = await listWorkflowVersions(cid, id);
    return text({ id: w.id, status: w.status, version: w.version, toastAudience: w.toastAudience, definition: toDefinition(w), versions: versions.map((v) => ({ version: v.version, source: v.source, changeNote: v.changeNote, createdAt: v.createdAt })), updatedAt: w.updatedAt, createdAt: w.createdAt });
  });
  server.registerTool("validate_workflow", { title: "Workflows - Validate workflow", description: "Dry-run validation of a definition (trigger/action configs, step references). Returns issues and warnings.", inputSchema: { definition: z.record(z.string(), z.unknown()) } }, async ({ definition }) => text(validateDefinition(definition)));
  server.registerTool("create_workflow", { title: "Workflows - Create workflow", description: "Creates a workflow from a definition (see resource aiup://docs/workflow-schema). Starts as draft unless activate=true.", inputSchema: { definition: z.record(z.string(), z.unknown()), activate: z.boolean().optional(), changeNote: z.string().optional() } }, async ({ definition, activate, changeNote }) => {
    require(auth, "workflows:write");
    const res = await createWorkflow(cid, definition, auth.user.id, "mcp", { status: activate ? "active" : "draft", changeNote });
    if (!res.ok) return fail(JSON.stringify({ issues: res.issues }, null, 2));
    await audit(auth, "workflow.created", res.workflow.id, { name: res.workflow.name });
    return text({ id: res.workflow.id, status: res.workflow.status, version: res.workflow.version, warnings: res.warnings });
  });
  server.registerTool(
    "update_workflow",
    { title: "Workflows - Update workflow", description: "Replaces the definition (new version). Pass the full definition or a partial patch ({name?, description?, trigger?, steps?}) – partial patches are merged onto the current definition. To edit one step, fetch the workflow, modify the step and send the whole steps array.", inputSchema: { id: z.string().uuid(), definition: z.record(z.string(), z.unknown()).optional(), patch: z.record(z.string(), z.unknown()).optional(), changeNote: z.string().optional() } },
    async ({ id, definition, patch, changeNote }) => {
      require(auth, "workflows:write");
      const existing = await getWorkflow(cid, id);
      if (!existing) return fail("workflow not found");
      const next = definition ?? { ...toDefinition(existing), ...(patch ?? {}) };
      const res = await updateWorkflow(cid, id, next, auth.user.id, "mcp", { changeNote });
      if (!res.ok) return fail(JSON.stringify({ issues: res.issues }, null, 2));
      await audit(auth, "workflow.updated", id, { version: res.workflow.version });
      return text({ id, version: res.workflow.version, status: res.workflow.status, warnings: res.warnings });
    },
  );
  server.registerTool("set_workflow_status", { title: "Workflows - Set status", description: "Activate or pause a workflow.", inputSchema: { id: z.string().uuid(), status: z.enum(["active", "paused", "draft"]) } }, async ({ id, status }) => {
    require(auth, "workflows:write");
    const w = await setWorkflowStatus(cid, id, status, auth.user.id);
    if (!w) return fail("workflow not found");
    return text({ id, status: w.status });
  });
  server.registerTool("delete_workflow", { title: "Workflows - Delete workflow", description: "Deletes a workflow and its run history. Irreversible.", inputSchema: { id: z.string().uuid(), confirm: z.literal(true).describe("must be true") } }, async ({ id }) => {
    require(auth, "workflows:write");
    const w = await getWorkflow(cid, id);
    if (!w) return fail("workflow not found");
    await deleteWorkflow(cid, id, auth.user.id);
    await audit(auth, "workflow.deleted", id, { name: w.name });
    return text({ deleted: id });
  });

  // ---- runs -----------------------------------------------------------------
  server.registerTool("list_runs", { title: "Runs - List runs", description: "Recent runs, optionally filtered by workflow/status.", inputSchema: { workflowId: z.string().uuid().optional(), status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]).optional(), limit: z.number().int().min(1).max(200).optional(), sinceHours: z.number().min(0).optional() } }, async ({ workflowId, status, limit, sinceHours }) => {
    require(auth, "runs:read");
    const runs = await listRuns(cid, { workflowId, status, limit: limit ?? 50, since: sinceHours ? new Date(Date.now() - sinceHours * 3_600_000) : undefined });
    return text(runs.map((r) => ({ id: r.id, workflowId: r.workflowId, workflowName: r.workflowName, status: r.status, triggerType: r.triggerType, error: r.error, durationMs: r.durationMs, createdAt: r.createdAt, finishedAt: r.finishedAt })));
  });
  server.registerTool("get_run", { title: "Runs - Get run", description: "One run with trigger event and every step's input/output/usage.", inputSchema: { runId: z.string().uuid() } }, async ({ runId }) => {
    require(auth, "runs:read");
    const run = await getRunWithSteps(cid, runId);
    if (!run) return fail("run not found");
    return text(run);
  });
  server.registerTool("trigger_workflow", { title: "Runs - Trigger workflow", description: "Starts a run now. `input` becomes the trigger payload (for manual triggers: {{ trigger.input }}); omit to use the trigger's sample payload.", inputSchema: { id: z.string().uuid(), input: z.record(z.string(), z.unknown()).optional() } }, async ({ id, input }) => {
    require(auth, "runs:trigger");
    const w = await getWorkflow(cid, id);
    if (!w) return fail("workflow not found");
    let payload: Record<string, unknown> = input ?? { ...(getTrigger(w.trigger.type)?.samplePayload ?? {}) };
    if (w.trigger.type === "manual") payload = { input: input ?? {}, startedBy: auth.user.id };
    const runId = await startRun(w, payload, { triggeredBy: auth.user.id });
    return runId ? text({ runId }) : fail("run not created");
  });
  server.registerTool("get_workflow_stats", { title: "Runs - Workflow statistics", description: "Runs, success rate, durations, tokens and errors for one workflow (or all when id omitted).", inputSchema: { id: z.string().uuid().optional(), days: z.number().int().min(1).max(90).optional() } }, async ({ id, days }) => {
    require(auth, "runs:read");
    return text(await workflowStats(cid, id ?? null, days ?? 14));
  });

  // ---- site pages (landing, imprint, privacy + custom pages) -----------------
  const pageParam = z.string().min(1).max(60).describe('"landing" | "imprint" | "privacy", or the slug of a custom page (list_pages)');
  const SITE_PAGE_ERRORS: Record<SitePageError, string> = {
    page_limit: `there are already ${MAX_CUSTOM_PAGES} custom pages – the limit per community`,
    slug_invalid: "slug must be lowercase letters, digits and single hyphens (max 60)",
    slug_reserved: "the app uses this address itself – pick another slug",
    slug_taken: "another page already has this slug",
    title_invalid: "title is missing or longer than 40 characters",
    definition_invalid: "definition is invalid",
  };
  const findPage = async (name: string): Promise<ResolvedPage | undefined> => {
    const community = await loadCommunity(cid);
    return community ? resolvePage(community, name) : undefined;
  };
  server.registerTool("list_pages", { title: "Pages - List pages", description: "All public pages: the fixed landing, imprint and privacy pages plus the custom pages (slug, title, address, switches, current version) and how many custom pages are still free.", inputSchema: {} }, async () => {
    require(auth, "landing:read");
    const community = await loadCommunity(cid);
    if (!community) return fail("community not found");
    const custom = await listSitePages(cid);
    const pages = await Promise.all([
      ...SITE_PAGES.map(async (p) => ({ page: p, kind: "fixed", url: fixedPageUrl(p), enabled: (await resolvePage(community, p))?.enabled ?? false, version: (await getCurrentLandingVersion(cid, p))?.version ?? null })),
      ...custom.map(async (p) => ({ page: p.slug, kind: "custom", title: p.title, url: `/${p.slug}`, enabled: p.enabled, showInNav: p.showInNav, sortOrder: p.sortOrder, version: (await getCurrentLandingVersion(cid, { sitePageId: p.id }))?.version ?? null })),
    ]);
    return text({ pages, customPagesFree: Math.max(0, MAX_CUSTOM_PAGES - custom.length), maxCustomPages: MAX_CUSTOM_PAGES });
  });
  server.registerTool("get_page", { title: "Pages - Get content", description: "Current definition, enabled state and version of one public page: landing at \"/\", imprint at /imprint, privacy at /privacy, custom pages at /<slug>. Read resource aiup://docs/pages for the format and design rules.", inputSchema: { page: pageParam } }, async ({ page }) => {
    require(auth, "landing:read");
    const found = await findPage(page);
    if (!found) return fail(`page "${page}" not found – list_pages shows all pages`);
    const current = await getCurrentLandingVersion(cid, found.ref);
    return text({ page: found.name, url: found.url, title: found.sitePage?.title, showInNav: found.sitePage?.showInNav, enabled: found.enabled, version: current?.version ?? null, definition: current?.definition ?? null });
  });
  server.registerTool("validate_page", { title: "Pages - Validate", description: "Dry-run validation of a page definition against the shared section schema. Returns issues without saving, plus warnings about things that would not show on the public page (missing images, event sections without a connected event service, posts sections without a public collection, links to missing or disabled pages).", inputSchema: { definition: z.record(z.string(), z.unknown()) } }, async ({ definition }) => {
    const res = validateLandingDefinition(definition);
    return text(res.ok ? { ...res, warnings: await landingWarnings(cid, res.definition) } : res);
  });
  server.registerTool(
    "update_page",
    { title: "Pages - Update", description: "Validates and saves the full definition of one page as a new version (append-only history per page; restore is always possible). Does not change the enabled flag.", inputSchema: { page: pageParam, definition: z.record(z.string(), z.unknown()), changeNote: z.string().max(300).optional() } },
    async ({ page, definition, changeNote }) => {
      require(auth, "landing:write");
      const found = await findPage(page);
      if (!found) return fail(`page "${page}" not found – create custom pages with create_page`);
      const res = await saveLandingVersion(cid, found.ref, definition, auth.user.id, "mcp", changeNote);
      if (!res.ok) return fail(JSON.stringify({ issues: res.issues }, null, 2));
      await audit(auth, "landing.updated", res.row.id, { page: pageLabel(found.ref), version: res.row.version }, "landing");
      return text({ page: found.name, version: res.row.version, warnings: res.warnings });
    },
  );
  server.registerTool("list_page_versions", { title: "Pages - List versions", description: "Version history of one page (source ui/mcp, change notes).", inputSchema: { page: pageParam } }, async ({ page }) => {
    require(auth, "landing:read");
    const found = await findPage(page);
    if (!found) return fail(`page "${page}" not found`);
    const versions = await listLandingVersions(cid, found.ref);
    return text(versions.map((v) => ({ version: v.version, source: v.source, changeNote: v.changeNote, changedBy: v.changedByName, createdAt: v.createdAt })));
  });
  server.registerTool("restore_page_version", { title: "Pages - Restore version", description: "Copies an older version of one page forward as its new current version (history stays intact).", inputSchema: { page: pageParam, version: z.number().int().min(1) } }, async ({ page, version }) => {
    require(auth, "landing:write");
    const found = await findPage(page);
    if (!found) return fail(`page "${page}" not found`);
    const row = await restoreLandingVersion(cid, found.ref, version, auth.user.id, "mcp");
    if (!row) return fail("version not found");
    await audit(auth, "landing.restored", row.id, { page: pageLabel(found.ref), restored: version, newVersion: row.version }, "landing");
    return text({ page: found.name, version: row.version });
  });
  server.registerTool("set_page_enabled", { title: "Pages - Enable or disable", description: "Turns one public page on or off. Landing off: \"/\" redirects to login resp. the app home; every other page answers 404 while off.", inputSchema: { page: pageParam, enabled: z.boolean() } }, async ({ page, enabled }) => {
    require(auth, "landing:write");
    const found = await findPage(page);
    if (!found) return fail(`page "${page}" not found`);
    if (enabled && !(await getCurrentLandingVersion(cid, found.ref))) return fail(`no content for page "${page}" yet – create a version with update_page first`);
    if (typeof found.ref === "string") await updateCommunity(cid, { [pageEnabledColumn(found.ref)]: enabled });
    else await setSitePageEnabled(cid, found.ref.sitePageId, enabled);
    await audit(auth, "settings.page.toggled", cid, { page: pageLabel(found.ref), enabled }, "settings");
    return text({ page: found.name, enabled });
  });
  server.registerTool(
    "create_page",
    {
      title: "Pages - Create custom page",
      description: `Creates a custom public page at "/<slug>" (switched off; at most ${MAX_CUSTOM_PAGES} per community). kind "blog"/"changelog" also creates a collection cleared for public pages with a matching template and a posts section; "blank"/"features" start with simple sections. Pass a definition to start with your own content instead of the starter.`,
      inputSchema: {
        slug: z.string().describe("path segment, lowercase letters, digits and single hyphens; addresses the app uses itself are reserved"),
        title: z.string().describe("name in the navigation and admin tabs, max 40"),
        kind: z.enum(SITE_PAGE_KINDS).optional().describe("blank (default) | features | blog | changelog"),
        showInNav: z.boolean().optional(),
        definition: z.record(z.string(), z.unknown()).optional().describe("optional first version; replaces the starter content"),
      },
    },
    async ({ slug, title, kind, showInNav, definition }) => {
      require(auth, "landing:write");
      const community = await loadCommunity(cid);
      if (!community) return fail("community not found");
      if (!(await canManagePublicPages(cid))) return fail("this community has no host of its own and cannot publish pages");
      const res = await createSitePageWithSetup(community, kind ?? "blank", { slug, title, showInNav }, auth.user.id, "mcp");
      if (!res.ok) return fail(SITE_PAGE_ERRORS[res.error]);
      let version = 1;
      let warnings: string[] = [];
      if (definition) {
        const saved = await saveLandingVersion(cid, { sitePageId: res.page.id }, definition, auth.user.id, "mcp", "initial content");
        if (!saved.ok) return fail(JSON.stringify({ created: res.page.slug, note: "page created with starter content, your definition was rejected", issues: saved.issues }, null, 2));
        version = saved.row.version;
        warnings = saved.warnings;
      }
      return text({ page: res.page.slug, url: `/${res.page.slug}`, enabled: false, version, collectionId: res.collectionId ?? null, warnings, next: "set_page_enabled to publish it" });
    },
  );
  server.registerTool(
    "update_page_settings",
    {
      title: "Pages - Update custom page settings",
      description: "Title, slug, navigation flag and order of a custom page. Merge semantics: omitted fields keep their value. Changing the slug breaks old links.",
      inputSchema: { page: pageParam, title: z.string().optional(), slug: z.string().optional(), showInNav: z.boolean().optional(), sortOrder: z.number().int().min(0).max(100).optional() },
    },
    async ({ page, ...patch }) => {
      require(auth, "landing:write");
      const found = await findPage(page);
      if (!found?.sitePage) return fail(`custom page "${page}" not found`);
      const res = await updateSitePageSettings(cid, found.sitePage.id, patch, auth.user.id);
      if (!res) return fail(`custom page "${page}" not found`);
      if (!res.ok) return fail(SITE_PAGE_ERRORS[res.error]);
      return text({ page: res.page.slug, url: `/${res.page.slug}`, title: res.page.title, showInNav: res.page.showInNav, sortOrder: res.page.sortOrder });
    },
  );
  server.registerTool("list_page_media", { title: "Pages - List media", description: "Publicly served images usable on all site pages (reference them as mediaId; one shared pool). Upload new ones under Admin → Web pages.", inputSchema: {} }, async () => {
    require(auth, "landing:read");
    const media = await listLandingMedia(cid);
    return text(media.map((m) => ({ id: m.id, name: m.originalName, mime: m.mime, width: m.width, height: m.height, size: m.size, url: `/api/files/${m.id}` })));
  });

  // ---- collections (knowledge areas, templates, entries) --------------------
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const resolveArea = async (idOrSlug: string): Promise<KnowledgeArea | undefined> => (UUID_RE.test(idOrSlug) ? getAreaById(cid, idOrSlug) : getAreaBySlug(cid, idOrSlug));
  const resolveTemplate = async (idOrKey: string): Promise<ContentTemplate | undefined> =>
    UUID_RE.test(idOrKey) ? getTemplateById(cid, idOrKey) : isSystemTemplateKey(idOrKey) ? getTemplateBySystemKey(idOrKey) : undefined;
  const collectionInput = z.string().describe("collection id (uuid) or slug");
  const templateInput = z.string().describe("template id (uuid) or systemKey (text | image | link | video)");
  const httpUrl = z.string().trim().max(2000).regex(/^https?:\/\//i, "must be an http(s) URL");
  // Evaluation criteria: keys are optional on write and derived from the title when missing.
  const evaluationInput = z
    .object({
      providerId: z.string().max(100).optional().describe('llm provider id or "default"'),
      model: z.string().max(200).optional().describe('model id or "default"'),
      criteria: z
        .array(
          z.object({
            key: z.string().max(40).optional(),
            title: z.string().trim().min(1).max(MAX_CRITERION_TITLE).describe("1–3 words"),
            instruction: z.string().trim().min(1).max(MAX_CRITERION_INSTRUCTION).describe("what the model has to check"),
          }),
        )
        .max(MAX_CRITERIA),
    })
    .describe("LLM criteria checked against every entry of the template");
  type EvaluationInput = z.infer<typeof evaluationInput>;
  const normalizeEvaluation = (input: EvaluationInput) => {
    const criteria: EvaluationCriterion[] = [];
    for (const c of input.criteria) criteria.push({ key: c.key || criterionKeyFromTitle(c.title, criteria.map((x) => x.key)), title: c.title, instruction: c.instruction });
    const res = validateEvaluation({ providerId: input.providerId || "default", model: input.model || "default", criteria });
    return res.evaluation ?? { issues: res.issues };
  };
  // Entry image (structured entries, stored on version.mediaId): existing media id or server-side URL import.
  const resolveEntryImage = async (image: { mediaId?: string; url?: string }): Promise<{ mediaId: string } | { error: string }> => {
    if ((image.mediaId ? 1 : 0) + (image.url ? 1 : 0) !== 1) return { error: "image: pass exactly one of mediaId or url" };
    if (image.mediaId) return { mediaId: image.mediaId };
    try {
      const media = await importImageFromUrl(image.url!, auth.community.id, auth.user.id);
      return { mediaId: media.id };
    } catch (err) {
      return { error: `image url could not be imported: ${err instanceof Error ? err.message : "unknown error"} – must be a public http(s) URL returning jpeg/png/webp/gif under ${env.MAX_UPLOAD_MB} MB` };
    }
  };

  server.registerTool("list_collections", { title: "Collections - List collections", description: "All collections with purpose, entry count and available templates. Read resource aiup://docs/collections for the template format.", inputSchema: {} }, async () => {
    require(auth, "knowledge:read");
    const [areas, assignments] = await Promise.all([listAreas(cid), listAllAssignments(cid)]);
    return text(
      areas.map((a) => {
        const assigned = assignments.get(a.id);
        return { id: a.id, slug: a.slug, name: a.name, purpose: a.purpose, description: a.description, layout: a.layout, sortMode: a.sortMode, votingEnabled: a.votingEnabled, entryCount: a.contentCount, publicOnSite: a.publicOnSite, templates: assigned?.length ? assigned : "system-defaults" };
      }),
    );
  });

  server.registerTool("list_templates", { title: "Templates - List templates", description: "All content templates with version and how many collections they are assigned to.", inputSchema: {} }, async () => {
    require(auth, "knowledge:read");
    const templates = await listTemplates(cid);
    return text(
      templates.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        systemKey: t.systemKey,
        isSystem: t.isSystem,
        version: t.version,
        assignmentCount: t.assignmentCount,
        criteriaCount: t.evaluation.criteria.length,
        updatedAt: t.updatedAt,
      })),
    );
  });

  server.registerTool("get_template", { title: "Templates - Get template", description: "One template with its full definition (element keys for create_entry answers).", inputSchema: { template: templateInput } }, async ({ template }) => {
    require(auth, "knowledge:read");
    const t = await resolveTemplate(template);
    if (!t) return fail("template not found");
    return text({ id: t.id, name: t.name, description: t.description, systemKey: t.systemKey, isSystem: t.isSystem, version: t.version, definition: t.definition, evaluation: t.evaluation, updatedAt: t.updatedAt });
  });

  server.registerTool("validate_structure", { title: "Templates - Validate definition", description: "Dry-run validation of a template definition. Returns issues (blocking) and warnings without saving.", inputSchema: { definition: z.record(z.string(), z.unknown()) } }, async ({ definition }) => {
    const res = validateStructure(definition);
    return text({ valid: !!res.def, issues: res.issues, warnings: res.warnings });
  });

  server.registerTool(
    "save_template",
    {
      title: "Templates - Save template",
      description:
        "Creates a template (omit id) or updates one (a new version is written only when the definition changed; entries keep their snapshot until they opt into the upgrade). Pass `evaluation` to set the LLM criteria (omit to keep them). System templates are managed by the application and cannot be changed – use set_template_evaluation for their criteria.",
      inputSchema: {
        id: z.string().uuid().optional(),
        name: z.string().trim().min(1).max(200),
        description: z.string().max(1000).optional(),
        icon: z.string().max(50).optional(),
        definition: z.record(z.string(), z.unknown()),
        evaluation: evaluationInput.optional(),
        changeNote: z.string().max(500).optional(),
      },
    },
    async ({ id, name, description, icon, definition, evaluation, changeNote }) => {
      require(auth, "knowledge:write");
      const res = validateStructure(definition);
      if (!res.def) return fail(JSON.stringify({ issues: res.issues }, null, 2));
      const evaluated = evaluation ? normalizeEvaluation(evaluation) : undefined;
      if (evaluated && "issues" in evaluated) return fail(JSON.stringify({ issues: evaluated.issues }, null, 2));
      const saved = await saveTemplate(cid, { id, name, description: description || null, icon, definition: res.def, evaluation: evaluated }, auth.user.id, changeNote);
      if ("error" in saved) return fail(saved.error === "system" ? "system templates cannot be changed" : "template not found");
      if (evaluated) await deleteEvaluationsForTemplate(saved.id, evaluated.criteria.map((c) => c.key));
      return text({ id: saved.id, version: saved.version, criteriaCount: saved.evaluation.criteria.length, warnings: res.warnings });
    },
  );

  server.registerTool(
    "set_template_evaluation",
    {
      title: "Templates - Set evaluation criteria",
      description:
        "Replaces the LLM criteria (and the model) of a template without touching its definition – works for system templates too. Pass an empty criteria array to switch the check off. With recheck=true every existing entry of the template is queued for a fresh check (one LLM call per entry and criterion).",
      inputSchema: { template: templateInput, evaluation: evaluationInput, recheck: z.boolean().optional() },
    },
    async ({ template, evaluation, recheck }) => {
      require(auth, "knowledge:write");
      const t = await resolveTemplate(template);
      if (!t) return fail("template not found");
      const normalized = normalizeEvaluation(evaluation);
      if ("issues" in normalized) return fail(JSON.stringify({ issues: normalized.issues }, null, 2));
      const saved = await setTemplateEvaluation(cid, t.id, normalized, auth.user.id);
      if (!saved) return fail("template not found");
      await deleteEvaluationsForTemplate(t.id, normalized.criteria.map((c) => c.key));
      let queued = 0;
      if (recheck && normalized.criteria.length > 0) {
        const entries = await listContentIdsForTemplate(t.id);
        for (const e of entries) await enqueueEvaluation(e.contentId, e.versionId);
        queued = entries.length;
      }
      await audit(auth, "content_template.evaluation_updated", t.id, { criteria: normalized.criteria.length, queued }, "content_template");
      return text({ id: t.id, criteria: normalized.criteria, queuedForRecheck: queued });
    },
  );

  server.registerTool("delete_template", { title: "Templates - Delete template", description: "Deletes a custom template and removes its collection assignments. Entries keep their snapshots. System templates cannot be deleted.", inputSchema: { id: z.string().uuid(), confirm: z.literal(true).describe("must be true") } }, async ({ id }) => {
    require(auth, "knowledge:write");
    const res = await deleteTemplate(cid, id, auth.user.id);
    if (!res.ok) return fail(res.reason === "system" ? "system templates cannot be deleted" : "template not found");
    return text({ deleted: true, id });
  });

  server.registerTool(
    "set_collection_templates",
    { title: "Collections - Assign templates", description: "Replaces the templates offered in a collection (array order = display order). An empty array reverts to the system templates.", inputSchema: { collection: collectionInput, templateIds: z.array(z.string().uuid()).max(100) } },
    async ({ collection, templateIds }) => {
      require(auth, "knowledge:write");
      const area = await resolveArea(collection);
      if (!area) return fail("collection not found");
      const unique = [...new Set(templateIds)];
      for (const tplId of unique) {
        if (!(await getTemplateById(cid, tplId))) return fail(`template ${tplId} not found`);
      }
      await setAreaTemplates(cid, area.id, unique, auth.user.id);
      return text({ collectionId: area.id, templateIds: unique.length ? unique : "system-defaults" });
    },
  );

  // --- External channel: the public form of a collection (docs/externe-formulare.md) ---

  /** Copy-and-paste code for other websites, see src/lib/form-embed-script.ts. */
  const embedCode = (url: string) => {
    const { origin, pathname } = new URL(url);
    const token = pathname.split("/").pop() ?? "";
    const script = `<script src="${origin}/api/forms/embed.js" async></script>`;
    return {
      inline: `${script}\n<aiup-form token="${token}"></aiup-form>`,
      floatingButton: `${script}\n<aiup-form token="${token}" mode="button" label="Feedback"></aiup-form>`,
      link: `${script}\n<a href="${url}" data-aiup-form="${token}">Feedback</a>`,
    };
  };

  const describeForm = async (area: KnowledgeArea) => {
    const view = await getCollectionForm(cid, area.id);
    if (!view) return undefined;
    return {
      collectionId: area.id,
      collection: area.slug,
      configured: Boolean(view.form),
      enabled: view.settings.enabled,
      url: view.url,
      submissionCount: view.form?.submissionCount ?? 0,
      settings: { templateId: view.settings.templateId, fieldKeys: view.settings.fieldKeys, texts: view.settings.texts, contact: view.settings.contact, mailReply: view.settings.mailReply, success: view.settings.success, dailyLimit: view.settings.dailyLimit },
      embed: view.url && view.settings.enabled ? embedCode(view.url) : null,
      templates: view.templates.map((tpl) => ({
        id: tpl.id,
        name: tpl.name,
        fields: tpl.definition.elements.map((el) => ({ key: el.key, label: el.label, type: el.type, required: Boolean(el.required), possible: isFormFieldAllowed(el), answerable: isAnswerable(el) })),
      })),
    };
  };

  const formSaveError = (reason: string) =>
    reason === "noTemplate"
      ? "the form has no template – set templateId with update_collection_form first"
      : reason === "noFields"
        ? "the form has no field a person could fill in – set fieldKeys with update_collection_form (get_collection_form lists the possible fields)"
        : reason === "template"
          ? "this template is not offered in the collection (get_collection_form lists the ones that are)"
          : "collection not found";

  server.registerTool(
    "get_collection_form",
    { title: "Collections - Get public form", description: "The external channel of a collection: settings of its public form, whether it is open, its address, the number of submissions, the templates and fields it can be made of, and embed code for other websites. See resource aiup://docs/collections.", inputSchema: { collection: collectionInput } },
    async ({ collection }) => {
      require(auth, "knowledge:read");
      const area = await resolveArea(collection);
      const form = area && (await describeForm(area));
      return form ? text(form) : fail("collection not found");
    },
  );

  server.registerTool(
    "update_collection_form",
    {
      title: "Collections - Set up public form",
      description: "Sets what a collection's public form asks and says: template, the fields shown to outsiders, built-in contact fields, texts, success message, daily limit. Fields left out keep their value. Does not open or close the form – that is set_collection_form_enabled. See resource aiup://docs/collections.",
      inputSchema: {
        collection: collectionInput,
        templateId: z.string().optional().describe("template id (uuid) or systemKey; must be offered in the collection"),
        fieldKeys: z.array(z.string().max(40)).max(100).optional().describe("element keys shown to outsiders; everything else stays internal"),
        contact: z.enum(FORM_CONTACT_MODES).optional().describe("built-in name and e-mail fields"),
        mailReply: z.boolean().optional().describe("allow workflows to mail senders who ask for it (needs contact other than off)"),
        texts: z.object({ title: z.string().max(120), intro: z.string().max(2000), submitLabel: z.string().max(40), titleLabel: z.string().max(80) }).partial().optional(),
        success: z
          .object({ style: z.enum(FORM_SUCCESS_STYLES), title: z.string().max(120), body: z.string().max(2000), allowAnother: z.boolean(), redirectUrl: z.string().max(500).nullable(), waitForWorkflow: z.boolean(), waitSeconds: z.number().int() })
          .partial()
          .optional(),
        dailyLimit: z.number().int().optional(),
      },
    },
    async ({ collection, templateId, fieldKeys, contact, mailReply, texts, success, dailyLimit }) => {
      require(auth, "knowledge:write");
      const area = await resolveArea(collection);
      const view = area && (await getCollectionForm(cid, area.id));
      if (!area || !view) return fail("collection not found");

      let template = view.templates.find((tpl) => tpl.id === view.settings.templateId);
      if (templateId !== undefined) {
        const wanted = await resolveTemplate(templateId);
        template = wanted && view.templates.find((tpl) => tpl.id === wanted.id);
        if (!template) return fail(formSaveError("template"));
      }
      // A new template without a field list starts with everything the form can show, as the dialog does.
      const keys = fieldKeys ?? (templateId !== undefined && template ? template.definition.elements.filter(isFormFieldAllowed).map((el) => el.key) : view.settings.fieldKeys);
      if (fieldKeys && template) {
        const possible = new Map(template.definition.elements.map((el) => [el.key, isFormFieldAllowed(el)]));
        const unknown = fieldKeys.filter((k) => !possible.has(k));
        const impossible = fieldKeys.filter((k) => possible.get(k) === false);
        if (unknown.length) return fail(`unknown field keys: ${unknown.join(", ")} – the template has: ${[...possible.keys()].join(", ")}`);
        if (impossible.length) return fail(`these fields cannot be part of a public form (boards, graphs, qa, video, accordion lists): ${impossible.join(", ")}`);
      }
      const next: FormSettings = {
        ...view.settings,
        templateId: template?.id ?? null,
        fieldKeys: keys,
        contact: contact ?? view.settings.contact,
        mailReply: mailReply ?? view.settings.mailReply,
        texts: { ...view.settings.texts, ...texts },
        success: { ...view.settings.success, ...success },
        dailyLimit: dailyLimit ?? view.settings.dailyLimit,
      };
      const parsed = formSettingsSchema.safeParse(next);
      if (!parsed.success) return fail(`invalid settings: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      if (parsed.data.mailReply && parsed.data.contact === "off") return fail('mailReply needs the contact fields – set contact to "optional" or "required"');
      const res = await saveCollectionForm(cid, area.id, parsed.data, auth.user.id);
      if (!res.ok) return fail(formSaveError(res.reason));
      await audit(auth, "collection.form.updated", res.form.id, { areaId: area.id }, "collection_form");
      return text(await describeForm(area));
    },
  );

  server.registerTool(
    "set_collection_form_enabled",
    {
      title: "Collections - Open or close public form",
      description: "Opens or closes a collection's public form and returns its address. While open, anyone on the internet with the address can send entries into the collection – see resource aiup://docs/collections. The address stays the same across toggles. Requires scope knowledge:forms.",
      inputSchema: { collection: collectionInput, enabled: z.boolean() },
    },
    async ({ collection, enabled }) => {
      require(auth, "knowledge:forms");
      const area = await resolveArea(collection);
      const view = area && (await getCollectionForm(cid, area.id));
      if (!area || !view) return fail("collection not found");
      const res = await saveCollectionForm(cid, area.id, { ...view.settings, enabled }, auth.user.id);
      if (!res.ok) return fail(formSaveError(res.reason));
      return text({ collectionId: area.id, enabled: res.form.enabled, url: res.url, embed: res.form.enabled ? embedCode(res.url) : null });
    },
  );

  server.registerTool(
    "set_collection_public",
    { title: "Collections - Show on public pages", description: "Clears a collection for posts sections on public pages (blog, changelog) or withdraws that. Only entries published one by one (set_entry_published) become visible; switching it off hides all of them at once.", inputSchema: { collection: collectionInput, public: z.boolean() } },
    async ({ collection, public: value }) => {
      require(auth, "landing:write");
      if (!(await canManagePublicPages(cid))) return fail("this community has no host of its own and cannot publish pages");
      const area = await resolveArea(collection);
      if (!area) return fail("collection not found");
      await setCollectionPublic(cid, area.id, value, auth.user.id);
      return text({ collectionId: area.id, publicOnSite: value });
    },
  );
  server.registerTool(
    "set_entry_published",
    {
      title: "Collections - Publish entry",
      description:
        "Publishes an entry of a public collection (visible without sign-in on every page whose posts section shows the collection, including its images; later edits appear immediately) or withdraws it. The address slug is made at the first publish and kept. publishedAt back-dates the post – e.g. the day of a changelog release; posts are listed by this date.",
      inputSchema: {
        id: z.string().uuid(),
        published: z.boolean(),
        publishedAt: z.string().datetime({ offset: true }).optional().describe("ISO 8601, not in the future; default: now for a first publish, the stored date for a re-publish"),
      },
    },
    async ({ id, published, publishedAt }) => {
      require(auth, "knowledge:write");
      const date = publishedAt ? new Date(publishedAt) : undefined;
      if (date && date.getTime() > Date.now() + 60_000) return fail("publishedAt must not be in the future");
      const res = await setContentPublished(cid, id, published, auth.user.id, { publishedAt: date });
      if (!res.ok) return fail(res.error === "collection_not_public" ? "the collection is not shown on public pages – set_collection_public first" : "entry not found");
      const content = await getContent(cid, id);
      const postsPage = res.publishedAt && content ? await findPostsPageSlug(cid, content.areaId) : null;
      return text({ id, publishedAt: res.publishedAt, slug: res.slug, publicUrl: postsPage && res.slug ? `/${postsPage}/${res.slug}` : null, note: postsPage || !res.publishedAt ? undefined : "no published page has a posts section for this collection yet" });
    },
  );

  server.registerTool(
    "list_entries",
    { title: "Collections - List entries", description: "Entries of a collection (newest first), optionally filtered by type or full-text query.", inputSchema: { collection: collectionInput, type: z.enum(["markdown", "image", "video", "link", "structured"]).optional(), query: z.string().optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() } },
    async ({ collection, type, query, limit, offset }) => {
      require(auth, "knowledge:read");
      const area = await resolveArea(collection);
      if (!area) return fail("collection not found");
      const items = await listContents(cid, { areaId: area.id, type, query, limit: limit ?? 50, offset });
      return text(items.map((c) => ({ id: c.id, type: c.type, title: c.title, pinned: c.pinned, votes: c.voteCount, publishedAt: c.publishedAt, versionCount: c.versionCount, author: c.author?.name ?? null, structureVersion: c.version?.meta.structure?.structureVersion ?? null, hasImage: c.media?.kind === "image", updatedAt: c.updatedAt })));
    },
  );

  server.registerTool("get_entry", { title: "Collections - Get entry", description: "One entry with its markdown body; structured entries include the definition snapshot and the stored answers.", inputSchema: { id: z.string().uuid() } }, async ({ id }) => {
    require(auth, "knowledge:read");
    const c = await getContent(cid, id);
    if (!c) return fail("entry not found");
    const area = await getAreaById(cid, c.areaId);
    const s = c.version?.meta.structure;
    const postsPage = area?.publicOnSite && c.publishedAt && c.slug ? await findPostsPageSlug(cid, area.id) : null;
    return text({
      id: c.id,
      collectionId: c.areaId,
      collectionSlug: area?.slug ?? null,
      type: c.type,
      title: c.title,
      pinned: c.pinned,
      votes: c.voteCount,
      publishedAt: c.publishedAt,
      publicUrl: postsPage ? `/${postsPage}/${c.slug}` : null,
      versionCount: c.versionCount,
      author: c.author?.name ?? null,
      url: c.version?.url ?? null,
      bodyMarkdown: c.version?.bodyMarkdown ?? null,
      image: c.media?.kind === "image" ? { mediaId: c.media.id, url: `/api/files/${c.media.id}` } : null,
      structure: s ? { structureVersion: s.structureVersion, definition: s.definition, answers: s.answers } : null,
      evaluations: c.currentVersionId ? (await listEvaluations(c.currentVersionId)).map((e) => ({ criterion: e.criterionTitle, key: e.criterionKey, status: e.status, reason: e.reason, checkedAt: e.createdAt })) : [],
      updatedAt: c.updatedAt,
    });
  });

  server.registerTool(
    "create_entry",
    {
      title: "Collections - Create entry",
      description:
        "Creates an entry from a template. Pass `template` (id or systemKey) plus `answers` keyed by element key (call get_template first; markdown is generated server-side). Shortcut for automation: type markdown (+body) or link (+url, optional body) maps to the system templates and skips the availability check. With exactly one available template it is used implicitly. The key owner becomes the author.",
      inputSchema: {
        collection: collectionInput,
        title: z.string().trim().min(1).max(200),
        template: templateInput.optional(),
        answers: z.record(z.string(), z.unknown()).optional().describe("{ <element key>: <answer> }"),
        type: z.enum(["markdown", "link"]).optional().describe("shortcut via system templates; default markdown when body/url are used without template/answers"),
        body: z.string().max(200_000).optional().describe("shortcut: markdown body (type markdown) or note (type link)"),
        url: httpUrl.optional().describe("shortcut: type link"),
        image: z
          .object({ mediaId: z.string().uuid().optional().describe("existing uploaded image (media id)"), url: httpUrl.optional().describe("external image URL, imported server-side") })
          .optional()
          .describe("optional entry image (shown in the collection and at the top of the entry): exactly one of mediaId or url"),
      },
    },
    async ({ collection, title, template, answers, type, body, url, image }) => {
      require(auth, "knowledge:write");
      const area = await resolveArea(collection);
      if (!area) return fail("collection not found");
      let imageMediaId: string | null = null;
      if (image) {
        const resolved = await resolveEntryImage(image);
        if ("error" in resolved) return fail(resolved.error);
        imageMediaId = resolved.mediaId;
      }

      let tpl: ContentTemplate | undefined;
      let effectiveAnswers: unknown = answers;
      if (template) {
        tpl = await resolveTemplate(template);
        if (!tpl) return fail("template not found");
        if (!(await isTemplateAvailableForArea(area.id, tpl.id))) return fail("template is not available in this collection (assign it via set_collection_templates)");
        if (!answers) return fail("pass `answers` keyed by element key (call get_template for the definition)");
      } else if (type || body !== undefined || url !== undefined) {
        // legacy shortcut: markdown/link content via the system templates (availability check skipped for automation)
        const entryType = type ?? "markdown";
        if (entryType === "markdown") {
          if (!body?.trim()) return fail("type markdown needs a non-empty `body`");
          tpl = await getTemplateBySystemKey("text");
          effectiveAnswers = { body };
        } else {
          if (!url) return fail("type link needs a `url`");
          tpl = await getTemplateBySystemKey("link");
          effectiveAnswers = { url: { url }, ...(body?.trim() ? { note: body } : {}) };
        }
        if (!tpl) return fail("system templates missing – run db:migrate");
      } else {
        const available = await listAvailableTemplates(area.id);
        if (available.length === 1 && answers) {
          tpl = available[0];
        } else {
          return fail("pass `template` (id or systemKey) plus `answers`, or the type/body/url shortcut");
        }
      }

      const built = await buildStructuredVersionInput({ structureId: tpl.id, structureVersion: tpl.version, definition: tpl.definition }, title, effectiveAnswers, { imageMediaId, actorId: auth.user.id });
      if (!built.ok) return fail(JSON.stringify({ issues: built.issues, hint: "answer keys/shapes must match the template definition" }, null, 2));
      const content = await createContent(cid, area.id, "structured", built.input, auth.user.id);
      await audit(auth, "content.created", content.id, { collection: area.slug, type: "structured", templateId: tpl.id }, "content");
      return text({ id: content.id, type: "structured", href: `/knowledge/${area.slug}/${content.id}` });
    },
  );

  server.registerTool(
    "update_entry",
    {
      title: "Collections - Update entry",
      description:
        "Updates an entry (append-only: creates a new version). Structured entries validate `answers` against the entry's own definition snapshot – omit `answers` to keep the stored ones (e.g. title-only edits); pass upgrade=true (with full `answers`) to re-snapshot to the template's current version. Markdown/link entries accept body/url. Image/video entries only accept title/body. The entry image is kept unless `image` is passed.",
      inputSchema: {
        id: z.string().uuid(),
        title: z.string().trim().min(1).max(200).optional(),
        answers: z.record(z.string(), z.unknown()).optional(),
        upgrade: z.boolean().optional().describe("structured entries: validate answers against the template's CURRENT definition and store the new snapshot"),
        body: z.string().max(200_000).optional(),
        url: httpUrl.optional(),
        changeNote: z.string().max(500).optional(),
        image: z
          .object({
            mediaId: z.string().uuid().optional().describe("existing uploaded image (media id)"),
            url: httpUrl.optional().describe("external image URL, imported server-side"),
            remove: z.boolean().optional().describe("true removes the entry image"),
          })
          .optional()
          .describe("structured entries only – entry image: exactly one of mediaId, url or remove; omit to keep the current image"),
      },
    },
    async ({ id, title, answers, upgrade, body, url, changeNote, image }) => {
      require(auth, "knowledge:write");
      const c = await getContent(cid, id);
      if (!c || !c.version) return fail("entry not found");
      const v = c.version;
      const area = await getAreaById(cid, c.areaId);

      const input: ContentVersionInput = { title: title ?? c.title, bodyMarkdown: v.bodyMarkdown, mediaId: v.mediaId, url: v.url, meta: v.meta, changeNote: changeNote ?? null };
      if (image && c.type !== "structured") return fail(`image is only supported on structured entries (type is "${c.type}")`);
      if (c.type === "structured") {
        const prev = v.meta.structure;
        if (!prev) return fail("entry has no structure snapshot");
        // omitted image keeps the current one; remove clears it; mediaId/url replace it
        let imageMediaId: string | null = v.mediaId;
        if (image) {
          const chosen = (image.mediaId ? 1 : 0) + (image.url ? 1 : 0) + (image.remove ? 1 : 0);
          if (chosen !== 1) return fail("image: pass exactly one of mediaId, url or remove");
          if (image.remove) {
            imageMediaId = null;
          } else {
            const resolved = await resolveEntryImage(image);
            if ("error" in resolved) return fail(resolved.error);
            imageMediaId = resolved.mediaId;
          }
        }
        let snapshot: Pick<typeof prev, "structureId" | "structureVersion" | "definition"> = prev;
        if (upgrade) {
          const tpl = await getTemplateById(cid, prev.structureId);
          if (!tpl) return fail("the entry's template no longer exists – it keeps its snapshot");
          if (tpl.version <= prev.structureVersion) return fail("entry already uses the template's current version");
          if (!answers) return fail("upgrade needs full `answers` for the template's current definition (call get_template)");
          snapshot = { structureId: tpl.id, structureVersion: tpl.version, definition: tpl.definition };
        }
        const built = await buildStructuredVersionInput(snapshot, title ?? c.title, answers ?? prev.answers, { changeNote: changeNote ?? null, prevEnrichment: prev.enrichment, imageMediaId, prevAnswers: prev.answers, actorId: auth.user.id });
        if (!built.ok) return fail(JSON.stringify({ issues: built.issues, hint: upgrade ? "answers are validated against the template's CURRENT definition" : "answers are validated against this entry's own definition snapshot – call get_entry to see it" }, null, 2));
        input.bodyMarkdown = built.input.bodyMarkdown;
        input.mediaId = built.input.mediaId;
        input.meta = { ...v.meta, ...built.input.meta };
      } else {
        if (answers) return fail(`entry type is "${c.type}" – answers are only valid for structured entries`);
        if (body !== undefined) input.bodyMarkdown = body.trim() || null;
        if (url !== undefined) {
          if (c.type !== "link") return fail(`url can only be changed on link entries (type is "${c.type}")`);
          input.url = url;
          if (v.url !== url) input.meta = { ...v.meta, preview: undefined };
        }
        if (c.type === "markdown" && !input.bodyMarkdown) return fail("markdown entries need a non-empty body");
      }

      await addContentVersion(cid, id, input, auth.user.id);
      await audit(auth, "content.updated", id, { collection: area?.slug, type: c.type }, "content");
      return text({ id, versionNo: c.versionCount + 1, href: `/knowledge/${area?.slug ?? c.areaId}/${id}` });
    },
  );

  server.registerTool(
    "update_board",
    {
      title: "Collections - Update kanban board",
      description:
        "Changes a kanban board inside an entry step by step – add, edit, move and delete cards and columns – instead of sending the full board with update_entry. Cards and columns are referenced by id or by their exact title (case-insensitive, must be unique). Intents run in order, so a later one sees what an earlier one did; one that does not fit is skipped and reported, the rest still apply. If people are working on the board right now, the changes appear on their screens at once and are saved with their session shortly after; otherwise a new version is saved right away.",
      inputSchema: {
        id: z.string().uuid().describe("entry id"),
        key: z.string().optional().describe("element key of the kanban board; optional when the entry has exactly one"),
        ops: z.array(kanbanIntentSchema).min(1).max(100),
        changeNote: z.string().max(500).optional().describe("only used when the change is saved directly (no live session)"),
      },
    },
    async ({ id, key, ops, changeNote }) => {
      require(auth, "knowledge:write");
      const c = await getContent(cid, id);
      const snapshot = c?.version?.meta.structure;
      if (!c || !snapshot) return fail("entry not found or not created from a template");
      const el = findKanbanElement(snapshot.definition.elements, key);
      if ("error" in el) return fail(el.error);
      const res = await applyKanbanIntents(cid, id, el.key, ops, auth.user.id, { kind: "user" }, changeNote ?? null);
      if (!res.ok) return fail(res.error);
      const area = await getAreaById(cid, c.areaId);
      if (res.results.some((r) => r.ok)) await audit(auth, "content.updated", id, { collection: area?.slug, type: c.type, board: el.key, live: res.live }, "content");
      return text({ id, key: el.key, live: res.live, versionNo: res.versionNo ?? null, results: res.results, board: res.board, href: `/knowledge/${area?.slug ?? c.areaId}/${id}` });
    },
  );

  // ---- questions ------------------------------------------------------------
  // ---- meetings ------------------------------------------------------------
  const meetingOut = (m: Awaited<ReturnType<typeof getMeeting>> & object) => ({
    id: m.id,
    title: m.title,
    description: m.description,
    kind: m.kind,
    status: m.status,
    startsAt: m.startsAt?.toISOString() ?? null,
    startedAt: m.startedAt?.toISOString() ?? null,
    endedAt: m.endedAt?.toISOString() ?? null,
    recordingEnabled: m.recordingEnabled,
    recordingStatus: m.recordingStatus,
    hasRecording: !!m.recordingMediaId,
    hasTranscript: !!m.transcriptMarkdown,
    protocolVersion: m.protocolVersion,
    participantCount: m.participantCount,
    host: m.host ? { id: m.host.id, name: m.host.name } : null,
    space: { id: m.spaceId, slug: m.spaceSlug, name: m.spaceName },
    coverUrl: m.coverMediaId ? `${env.APP_URL}/api/files/${m.coverMediaId}` : null,
    href: `/meetings/${m.spaceSlug}/${m.id}`,
    url: `${env.APP_URL}/meetings/${m.spaceSlug}/${m.id}`,
  });
  const inviteOut = async (meetingId: string) => {
    if (!hasScope(auth, "meetings:invite")) return undefined;
    const inv = await getMeetingInvite(meetingId);
    return inv ? { enabled: inv.enabled, url: inv.enabled ? inv.url : null, registrations: inv.useCount } : { enabled: false, url: null, registrations: 0 };
  };
  const parseStartsAt = (v: string | null | undefined): Date | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null || v === "") return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`startsAt is not a valid ISO 8601 date: "${v}"`);
    return d;
  };

  server.registerTool("list_meeting_spaces", { title: "Meetings - List spaces", description: "All meeting spaces with purpose and meeting counts. Spaces are created in the UI only.", inputSchema: {} }, async () => {
    require(auth, "meetings:read");
    const spaces = await listSpaces(cid);
    return text(spaces.map((s) => ({ id: s.id, slug: s.slug, name: s.name, purpose: s.purpose, description: s.description, meetingCount: s.meetingCount, liveCount: s.liveCount })));
  });
  server.registerTool(
    "list_meetings",
    { title: "Meetings - List meetings", description: "Meetings (live first, then upcoming, then past), optionally filtered by space or status.", inputSchema: { spaceId: z.string().uuid().optional(), status: z.enum(["scheduled", "live", "ended"]).optional(), limit: z.number().int().min(1).max(200).optional() } },
    async ({ spaceId, status, limit }) => {
      require(auth, "meetings:read");
      const rows = await listMeetings(cid, { spaceId, status, limit });
      return text(rows.map(meetingOut));
    },
  );
  server.registerTool("get_meeting", { title: "Meetings - Get meeting", description: "One meeting with protocol and transcript markdown; includes the invite link state when the key has meetings:invite.", inputSchema: { id: z.string().uuid() } }, async ({ id }) => {
    require(auth, "meetings:read");
    const m = await getMeeting(cid, id);
    if (!m) return fail("meeting not found");
    return text({ ...meetingOut(m), protocolMarkdown: m.protocolMarkdown, transcriptMarkdown: m.transcriptMarkdown, invite: await inviteOut(m.id) });
  });
  server.registerTool(
    "create_meeting",
    {
      title: "Meetings - Create meeting",
      description: "Creates a video meeting in a space (read resource aiup://docs/meetings first). The key's owner becomes host.",
      inputSchema: {
        spaceId: z.string().uuid(),
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().max(MEETING_DESCRIPTION_MAX).optional().describe("Markdown"),
        startsAt: z.string().optional().describe("ISO 8601 with timezone; omit for an open room without a date"),
        recordingEnabled: z.boolean().optional().describe("audio recording of the call; default false"),
      },
    },
    async ({ spaceId, title, description, startsAt, recordingEnabled }) => {
      require(auth, "meetings:write");
      const spaces = await listSpaces(cid);
      const space = spaces.find((s) => s.id === spaceId);
      if (!space) return fail("meeting space not found – use list_meeting_spaces");
      let when: Date | null = null;
      try {
        when = parseStartsAt(startsAt) ?? null;
      } catch (err) {
        return fail((err as Error).message);
      }
      const meeting = await createMeeting(cid, spaceId, { title, description: description ?? null, kind: "video", startsAt: when, recordingEnabled: recordingEnabled ?? false }, auth.user.id);
      await audit(auth, "meeting.created", meeting.id, { spaceId, kind: "video" }, "meeting");
      const full = await getMeeting(cid, meeting.id);
      return text(full ? meetingOut(full) : { id: meeting.id });
    },
  );
  server.registerTool(
    "update_meeting",
    {
      title: "Meetings - Update meeting",
      description: "Changes title, description, date or recording flag of a meeting. Kind can only change while the meeting is still scheduled. Omitted fields stay; startsAt null removes the date and turns the meeting into an open room.",
      inputSchema: {
        id: z.string().uuid(),
        title: z.string().trim().min(1).max(200).optional(),
        description: z.string().trim().max(MEETING_DESCRIPTION_MAX).nullable().optional().describe("Markdown"),
        kind: z.literal("video").optional().describe("turns an older audio/protocol meeting into a video call"),
        startsAt: z.string().nullable().optional().describe("ISO 8601 with timezone; null removes the date (open room)"),
        recordingEnabled: z.boolean().optional(),
      },
    },
    async ({ id, title, description, kind, startsAt, recordingEnabled }) => {
      require(auth, "meetings:write");
      const existing = await getMeeting(cid, id);
      if (!existing) return fail("meeting not found");
      if (kind !== undefined && kind !== existing.kind && existing.status !== "scheduled") return fail("kind can only change while the meeting is scheduled");
      let when: Date | null | undefined;
      try {
        when = parseStartsAt(startsAt);
      } catch (err) {
        return fail((err as Error).message);
      }
      await updateMeeting(cid, id, { title, description, kind, startsAt: when, recordingEnabled }, auth.user.id);
      // Removing the date of a finished meeting turns it into an open room – open it again.
      if (when === null && existing.status === "ended") {
        const { reopenMeeting } = await import("@/server/meetings/livekit");
        await reopenMeeting(id);
      }
      await audit(auth, "meeting.updated", id, {}, "meeting");
      const full = await getMeeting(cid, id);
      return text(full ? meetingOut(full) : { id });
    },
  );
  server.registerTool(
    "set_meeting_cover",
    {
      title: "Meetings - Set cover image",
      description: "Sets or removes the cover image of a meeting. Pass imageUrl (public https URL of a jpeg/png/webp/gif; imported and re-encoded, ideally 1200×630 px) or remove=true. The cover is publicly served and becomes the OpenGraph image of the invite link.",
      inputSchema: { meetingId: z.string().uuid(), imageUrl: z.string().url().optional(), remove: z.boolean().optional() },
    },
    async ({ meetingId, imageUrl, remove }) => {
      require(auth, "meetings:write");
      const meeting = await getMeeting(cid, meetingId);
      if (!meeting) return fail("meeting not found");
      if (remove) {
        await updateMeeting(cid, meetingId, { coverMediaId: null }, auth.user.id);
        await audit(auth, "meeting.cover.removed", meetingId, {}, "meeting");
      } else {
        if (!imageUrl) return fail("pass imageUrl or remove=true");
        let media;
        try {
          media = await importImageFromUrl(imageUrl, auth.community.id, auth.user.id, "meeting");
        } catch (err) {
          return fail(`image import failed: ${(err as Error).message}`);
        }
        await updateMeeting(cid, meetingId, { coverMediaId: media.id }, auth.user.id);
        await audit(auth, "meeting.cover.set", meetingId, { mediaId: media.id, width: media.width, height: media.height }, "meeting");
      }
      const full = await getMeeting(cid, meetingId);
      return text(full ? meetingOut(full) : { id: meetingId });
    },
  );
  server.registerTool(
    "set_meeting_invite",
    {
      title: "Meetings - Enable or disable invite link",
      description: "Switches a meeting's invite link on or off and returns its URL. While enabled, anyone with the URL can register and is activated immediately – see resource aiup://docs/meetings. Requires scope meetings:invite.",
      inputSchema: { meetingId: z.string().uuid(), enabled: z.boolean() },
    },
    async ({ meetingId, enabled }) => {
      require(auth, "meetings:invite");
      const meeting = await getMeeting(cid, meetingId);
      if (!meeting) return fail("meeting not found");
      const inv = await setInviteEnabled(meeting.id, enabled, auth.user.id);
      await audit(auth, enabled ? "meeting.invite.enabled" : "meeting.invite.disabled", inv.id, { meetingId }, "meeting_invite");
      return text({ meetingId, title: meeting.title, enabled: inv.enabled, url: inv.enabled ? inv.url : null, registrations: inv.useCount });
    },
  );

  server.registerTool("list_questions", { title: "Questions - List questions", description: "Questions created by ask_user steps with response counts.", inputSchema: { questionKey: z.string().optional(), limit: z.number().int().min(1).max(200).optional() } }, async ({ questionKey, limit }) => {
    require(auth, "questions:read");
    const items = await listQuestions(cid, { questionKey, limit });
    return text(items.map((q) => ({ id: q.id, questionKey: q.questionKey, title: q.title, workflowName: q.workflowName, fields: q.fields, audience: q.audience, responseCount: q.responseCount, closedAt: q.closedAt, expiresAt: q.expiresAt, createdAt: q.createdAt })));
  });
  server.registerTool("get_question_results", { title: "Questions - Get results", description: "Distribution and individual answers for a question.", inputSchema: { questionId: z.string().uuid() } }, async ({ questionId }) => {
    require(auth, "questions:read");
    const r = await getQuestionWithResponses(cid, questionId);
    if (!r) return fail("question not found");
    return text({ question: { id: r.question.id, questionKey: r.question.questionKey, title: r.question.title, fields: r.question.fields, open: r.open }, stats: r.stats, responses: r.responses.map((x) => ({ user: x.user.name, answers: x.answers, at: x.createdAt })) });
  });

  return server;
}

function fieldDoc(f: { key: string; type: string; required?: boolean; label: { en: string }; help?: { en: string }; options?: { value: string; label: { en: string } }[] }) {
  return { key: f.key, type: f.type, required: !!f.required, label: f.label.en, help: f.help?.en, options: f.options?.map((o) => o.value) };
}
