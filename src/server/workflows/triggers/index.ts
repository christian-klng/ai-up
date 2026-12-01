import { z } from "zod";
import { registerTrigger } from "../registry";

const contentTypeList = z.array(z.enum(["markdown", "image", "video", "link"])).default([]);

const contentConfig = z.object({
  contentTypes: contentTypeList,
  areaIds: z.array(z.string().uuid()).default([]),
  /** Also fire for content created by workflows (default false to avoid loops) */
  includeWorkflowOrigin: z.boolean().default(false),
  /** Also fire for content an AI agent wrote (default false: one chat sentence can touch many entries) */
  includeAgentOrigin: z.boolean().default(false),
  /** Also fire for entries sent in through a collection's public form (default false: anyone can send) */
  includeExternalOrigin: z.boolean().default(false),
});
type ContentConfig = z.infer<typeof contentConfig>;

const contentFields = [
  { key: "contentTypes", type: "content-types" as const, label: { de: "Inhaltstypen", en: "Content types" }, help: { de: "Leer = alle Typen.", en: "Empty = all types." } },
  { key: "areaIds", type: "area" as const, label: { de: "Sammlungen", en: "Collections" }, help: { de: "Leer = alle Sammlungen.", en: "Empty = all collections." } },
  { key: "includeWorkflowOrigin", type: "boolean" as const, label: { de: "Auch von Workflows erzeugte Inhalte", en: "Also content created by workflows" }, help: { de: "Vorsicht: kann Schleifen erzeugen.", en: "Careful: can create loops." } },
  { key: "includeAgentOrigin", type: "boolean" as const, label: { de: "Auch von KI-Agenten erzeugte Inhalte", en: "Also content created by AI agents" }, help: { de: "Vorsicht: Ein Agent kann in einem Zug viele Einträge ändern.", en: "Careful: one agent turn can touch many entries." } },
  { key: "includeExternalOrigin", type: "boolean" as const, label: { de: "Auch extern eingesandte Einträge", en: "Also entries sent in from outside" }, help: { de: "Einsendungen über das öffentliche Formular einer Sammlung. Vorsicht: Jede Person im Internet kann sie auslösen.", en: "Submissions through a collection's public form. Careful: anyone on the internet can trigger them." } },
];

const contentPayloadDoc = {
  "content.id": "uuid of the content",
  "content.type": "markdown | image | video | link",
  "content.title": "title",
  "content.url": "external url (link/video/image by url) or null",
  "content.body": "markdown body or note (may be null)",
  "content.areaId": "collection (knowledge area) id",
  "content.areaName": "collection name",
  "content.areaPurpose": "purpose text of the collection",
  "content.authorId": "user id of the author",
  "content.authorName": "author display name",
  "content.versionNo": "version number",
  "content.href": "app-relative link to the content",
};

const contentSample = {
  content: { id: "00000000-0000-0000-0000-000000000000", type: "link", title: "Example article", url: "https://example.com/article", body: null, areaId: "…", areaName: "Tools", areaPurpose: "…", authorId: "…", authorName: "Jane", versionNo: 1, href: "/knowledge/tools/…" },
  origin: { kind: "user" },
};

function matchesContent(config: ContentConfig, payload: Record<string, unknown>): boolean {
  const c = payload.content as { type?: string; areaId?: string } | undefined;
  const origin = payload.origin as { kind?: string } | undefined;
  if (!c) return false;
  if (origin?.kind === "workflow" && !config.includeWorkflowOrigin) return false;
  if (origin?.kind === "agent" && !config.includeAgentOrigin) return false;
  if (origin?.kind === "external" && !config.includeExternalOrigin) return false;
  if (config.contentTypes.length && !config.contentTypes.includes(c.type as never)) return false;
  if (config.areaIds.length && !config.areaIds.includes(c.areaId ?? "")) return false;
  return true;
}

registerTrigger<ContentConfig>({
  type: "content.created",
  labels: { name: { de: "Inhalt erstellt", en: "Content created" }, description: { de: "Startet, wenn ein neuer Inhalt (Text, Bild, Video oder Link) gespeichert wird.", en: "Fires when a new content item (text, image, video or link) is saved." } },
  doc: "Fires when a member creates a content item in a collection (knowledge area). Filter by content type and/or collection. Entries sent in through a collection's public form (origin.kind=external, no author) fire only with includeExternalOrigin.",
  configSchema: contentConfig,
  fields: contentFields,
  payloadDoc: contentPayloadDoc,
  samplePayload: contentSample,
  matches: matchesContent,
  eventTypes: ["content.created"],
});

registerTrigger<ContentConfig>({
  type: "content.updated",
  labels: { name: { de: "Inhalt aktualisiert", en: "Content updated" }, description: { de: "Startet, wenn eine neue Version eines Inhalts gespeichert wird.", en: "Fires when a new version of a content item is saved." } },
  doc: "Fires when a content item gets a new version. Filter by content type and/or collection.",
  configSchema: contentConfig,
  fields: contentFields,
  payloadDoc: contentPayloadDoc,
  samplePayload: { ...contentSample, content: { ...contentSample.content, versionNo: 2 } },
  matches: matchesContent,
  eventTypes: ["content.updated"],
});

// ---------------------------------------------------------------------------
// content.voted – feature voting (src/server/domain/votes.ts)
// ---------------------------------------------------------------------------

const votedConfig = z.object({
  areaIds: z.array(z.string().uuid()).default([]),
  /** 0 = every vote; otherwise only the vote that brings the count to exactly this number */
  threshold: z.coerce.number().int().min(0).max(100000).default(0),
});

registerTrigger<z.infer<typeof votedConfig>>({
  type: "content.voted",
  labels: {
    name: { de: "Eintrag hochgewählt", en: "Entry upvoted" },
    description: { de: "Startet, wenn ein Mitglied für einen Eintrag stimmt – auf Wunsch nur, wenn eine bestimmte Stimmenzahl erreicht ist.", en: "Fires when a member upvotes an entry – optionally only when a given vote count is reached." },
  },
  doc: "Fires when a member upvotes an entry in a collection with voting switched on. Withdrawn votes do not fire. With threshold > 0 it fires only for the vote that brings the entry to exactly that many votes (e.g. threshold 10: notify the admins once an idea has 10 votes); if votes drop below and climb again, it fires again. trigger.votes is the count after the vote, trigger.voter who voted.",
  configSchema: votedConfig,
  fields: [
    { key: "areaIds", type: "area" as const, label: { de: "Sammlungen", en: "Collections" }, help: { de: "Leer = alle Sammlungen mit Abstimmung.", en: "Empty = every collection with voting." } },
    { key: "threshold", type: "number" as const, label: { de: "Bei genau so vielen Stimmen", en: "At exactly this many votes" }, min: 0, max: 100000, help: { de: "0 = bei jeder Stimme.", en: "0 = on every vote." } },
  ],
  payloadDoc: { ...contentPayloadDoc, votes: "vote count of the entry after this vote", "voter.id": "user id of the member who voted", "voter.name": "display name of the member who voted" },
  samplePayload: {
    content: { ...contentSample.content, type: "structured", title: "Dark mode for the dashboard", url: null, areaName: "Feature requests", href: "/knowledge/feature-requests/…" },
    votes: 10,
    voter: { id: "…", name: "Jane" },
    origin: { kind: "user" },
  },
  matches: (config, payload) => {
    const areaId = (payload.content as { areaId?: string } | undefined)?.areaId;
    if (config.areaIds.length && !config.areaIds.includes(areaId ?? "")) return false;
    return config.threshold === 0 || payload.votes === config.threshold;
  },
  eventTypes: ["content.voted"],
});

const scheduleConfig = z
  .object({
    mode: z.enum(["preset", "every", "cron"]).default("preset"),
    preset: z.enum(["weekdays_9", "daily_9", "hourly", "weekly_mon_9"]).default("weekdays_9"),
    everyMinutes: z.coerce.number().int().min(5).max(10080).default(30),
    cron: z.string().trim().default("0 9 * * 1-5"),
    timezone: z.string().trim().default("Europe/Berlin"),
  })
  .strict();
export type ScheduleConfig = z.infer<typeof scheduleConfig>;

registerTrigger<ScheduleConfig>({
  type: "schedule",
  labels: { name: { de: "Zeitplan", en: "Schedule" }, description: { de: "Startet regelmäßig, z. B. jeden Wochentag um 9 Uhr oder alle 30 Minuten.", en: "Runs on a schedule, e.g. every weekday at 9:00 or every 30 minutes." } },
  doc: "Time-based trigger. mode=preset (weekdays_9 | daily_9 | hourly | weekly_mon_9), mode=every (everyMinutes), or mode=cron (5-field cron expression). Timezone defaults to Europe/Berlin.",
  configSchema: scheduleConfig,
  fields: [
    { key: "mode", type: "select", label: { de: "Art", en: "Mode" }, required: true, options: [
      { value: "preset", label: { de: "Vorlage", en: "Preset" } },
      { value: "every", label: { de: "Alle N Minuten", en: "Every N minutes" } },
      { value: "cron", label: { de: "Cron-Ausdruck", en: "Cron expression" } },
    ] },
    { key: "preset", type: "select", label: { de: "Vorlage", en: "Preset" }, showIf: { key: "mode", equals: "preset" }, options: [
      { value: "weekdays_9", label: { de: "Jeden Wochentag um 09:00", en: "Every weekday at 09:00" } },
      { value: "daily_9", label: { de: "Täglich um 09:00", en: "Daily at 09:00" } },
      { value: "hourly", label: { de: "Stündlich", en: "Hourly" } },
      { value: "weekly_mon_9", label: { de: "Montags um 09:00", en: "Mondays at 09:00" } },
    ] },
    { key: "everyMinutes", type: "number", label: { de: "Intervall (Minuten)", en: "Interval (minutes)" }, min: 5, max: 10080, showIf: { key: "mode", equals: "every" } },
    { key: "cron", type: "cron", label: { de: "Cron-Ausdruck", en: "Cron expression" }, placeholder: "0 9 * * 1-5", showIf: { key: "mode", equals: "cron" }, help: { de: "Minute Stunde Tag Monat Wochentag", en: "minute hour day month weekday" } },
    { key: "timezone", type: "text", label: { de: "Zeitzone", en: "Timezone" }, placeholder: "Europe/Berlin" },
  ],
  payloadDoc: { scheduledFor: "ISO timestamp of the scheduled slot", firedAt: "ISO timestamp when the run was created" },
  samplePayload: { scheduledFor: new Date().toISOString(), firedAt: new Date().toISOString() },
});

const PRESET_CRON: Record<ScheduleConfig["preset"], string> = { weekdays_9: "0 9 * * 1-5", daily_9: "0 9 * * *", hourly: "0 * * * *", weekly_mon_9: "0 9 * * 1" };

/** Converts schedule config into BullMQ job scheduler options. */
export function scheduleToRepeat(config: ScheduleConfig): { pattern?: string; every?: number; tz?: string } {
  if (config.mode === "every") return { every: config.everyMinutes * 60_000 };
  const pattern = config.mode === "cron" ? config.cron : PRESET_CRON[config.preset];
  return { pattern, tz: config.timezone || "Europe/Berlin" };
}

const manualConfig = z.object({}).passthrough();
registerTrigger<Record<string, unknown>>({
  type: "manual",
  labels: { name: { de: "Manuell", en: "Manual" }, description: { de: "Wird von einem Admin in der App oder per MCP gestartet, optional mit Eingabedaten.", en: "Started by an admin in the app or via MCP, optionally with input data." } },
  doc: "No automatic trigger. Run from the admin UI or via MCP `trigger_workflow` with an arbitrary JSON `input`.",
  configSchema: manualConfig,
  fields: [],
  payloadDoc: { input: "arbitrary JSON passed when starting the run", startedBy: "user id" },
  samplePayload: { input: { topic: "example" } },
});

const questionAnsweredConfig = z.object({
  /** empty = any question */
  questionKey: z.string().trim().default(""),
});
registerTrigger<z.infer<typeof questionAnsweredConfig>>({
  type: "question.answered",
  labels: { name: { de: "Frage beantwortet", en: "Question answered" }, description: { de: "Startet, wenn ein Mitglied eine Frage (Aktion „Dem Nutzer Frage stellen“) beantwortet.", en: "Fires when a member answers a question (action “Ask the user”)." } },
  doc: "Fires on every answer to a question created by the ask_user action. Filter by questionKey (empty = all). Payload: question {id,key,title}, response.answers (by field key), user {id,name}, stats {responses, distribution}.",
  configSchema: questionAnsweredConfig,
  fields: [{ key: "questionKey", type: "question-key", label: { de: "Frage-Schlüssel", en: "Question key" }, help: { de: "Leer = jede Frage.", en: "Empty = any question." } }],
  payloadDoc: {
    "question.id": "question id",
    "question.key": "questionKey from the ask_user step",
    "question.title": "question title",
    "response.answers": "object keyed by field key, e.g. {{ trigger.response.answers.mood }}",
    "user.id": "answering user id",
    "user.name": "answering user name",
    "stats.responses": "number of responses so far",
    "stats.distribution": "per field: counts per option",
  },
  samplePayload: { question: { id: "…", key: "weekly_mood", title: "How was your week?" }, response: { answers: { mood: "Gut", comment: "Alles bestens" }, answeredAt: new Date().toISOString() }, user: { id: "…", name: "Jane" }, stats: { responses: 3, distribution: { mood: { Gut: 2, Mittel: 1 } } } },
  matches: (config, payload) => {
    const q = payload.question as { key?: string } | undefined;
    return !config.questionKey || q?.key === config.questionKey;
  },
  eventTypes: ["question.answered"],
});

// ---------------------------------------------------------------------------
// LLM
// ---------------------------------------------------------------------------
const llmErrorConfig = z.object({
  /** only this provider; empty = any */
  providerId: z.string().trim().default(""),
  /** optional substring the error message must contain (case-insensitive) */
  contains: z.string().trim().default(""),
});

registerTrigger<z.infer<typeof llmErrorConfig>>({
  type: "llm.error",
  labels: {
    name: { de: "LLM-Fehler", en: "LLM error" },
    description: {
      de: "Startet, wenn ein Aufruf an ein Sprachmodell fehlschlägt – z. B. um Admins bei einem Ausfall zu benachrichtigen.",
      en: "Fires when a call to a language model fails – e.g. to notify admins about an outage.",
    },
  },
  doc: "Fires when an LLM call fails, in a workflow step, an entry evaluation, an agent turn or a transcription. Throttled: at most one event per provider+model every 10 minutes, so an outage does not start dozens of runs. Beware of loops – a workflow reacting to this should not itself call an LLM on the same provider.",
  configSchema: llmErrorConfig,
  fields: [
    { key: "providerId", type: "llm-provider", label: { de: "Provider", en: "Provider" }, help: { de: "Leer = jeder Provider.", en: "Empty = any provider." } },
    { key: "contains", type: "text", label: { de: "Meldung enthält (optional)", en: "Message contains (optional)" }, help: { de: "Nur auslösen, wenn die Fehlermeldung diesen Text enthält.", en: "Only fire when the error message contains this text." } },
  ],
  payloadDoc: {
    "provider.id": "provider id",
    "provider.name": "provider name",
    model: "model id the call used",
    status: "HTTP status when the provider answered, else null (timeout, network)",
    message: "error message",
    source: "workflow | evaluation | agent | transcribe",
    sourceId: "run id, entry id resp. thread id (may be null)",
    href: "app-relative link to the failing item (may be null)",
  },
  samplePayload: {
    provider: { id: "00000000-0000-0000-0000-000000000000", name: "Scaleway", kind: "generic" },
    model: "glm-5.2",
    status: 429,
    message: "LLM request failed (429): rate limit exceeded",
    source: "agent",
    sourceId: "00000000-0000-0000-0000-000000000000",
    href: null,
    origin: { kind: "system" },
  },
  matches: (config, payload) => {
    const provider = payload.provider as { id?: string } | undefined;
    if (config.providerId && provider?.id !== config.providerId) return false;
    return !config.contains || String(payload.message ?? "").toLowerCase().includes(config.contains.toLowerCase());
  },
  eventTypes: ["llm.error"],
});

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------
const memberTriggerConfig = z.object({});
const memberPayloadDoc = {
  "user.id": "user id",
  "user.name": "display name",
  "user.email": "e-mail address",
  "user.locale": "de | en",
  "user.registrationMessage": "optional message entered at registration (may be null)",
  href: "app-relative link (pending list resp. member profile)",
  invite: "null, or {id, meetingId, meetingTitle, meetingHref} when the account was created through a meeting invite link (then it is active right away)",
};

registerTrigger<z.infer<typeof memberTriggerConfig>>({
  type: "member.registered",
  labels: { name: { de: "Neue Registrierung", en: "New registration" }, description: { de: "Startet, wenn sich jemand registriert und auf Freigabe wartet – z. B. um Admins zu benachrichtigen.", en: "Fires when someone registers and awaits approval – e.g. to notify admins." } },
  doc: "Fires when a new registration is created. Without `invite` the user is pending (not yet approved) and cannot sign in yet – do not message them; with `invite` the account came through a meeting invite link and is active immediately (member.approved fires as well).",
  configSchema: memberTriggerConfig,
  fields: [],
  payloadDoc: memberPayloadDoc,
  samplePayload: { user: { id: "00000000-0000-0000-0000-000000000000", name: "Jane Doe", email: "jane@example.com", locale: "de", registrationMessage: "Ich komme aus dem KI-Stammtisch München." }, href: "/admin/members?status=pending", invite: null },
  eventTypes: ["member.registered"],
});

registerTrigger<z.infer<typeof memberTriggerConfig>>({
  type: "member.approved",
  labels: { name: { de: "Neues Mitglied", en: "New member" }, description: { de: "Startet, wenn ein Admin eine Registrierung freigeschaltet hat – z. B. um das neue Mitglied allen vorzustellen.", en: "Fires when an admin has approved a registration – e.g. to introduce the new member to everyone." } },
  doc: "Fires when an admin approves a pending registration (user becomes active), and likewise when someone registers through a meeting invite link (`invite` set, actorId = the admin who created the link). Typical use: send_message or notify_user to everyone to welcome the new member.",
  configSchema: memberTriggerConfig,
  fields: [],
  payloadDoc: memberPayloadDoc,
  samplePayload: { user: { id: "00000000-0000-0000-0000-000000000000", name: "Jane Doe", email: "jane@example.com", locale: "de", registrationMessage: null }, href: "/members/00000000-0000-0000-0000-000000000000", invite: null },
  eventTypes: ["member.approved"],
});

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------
const meetingTriggerConfig = z.object({ spaceIds: z.array(z.string().uuid()).default([]), kinds: z.array(z.enum(["protocol", "audio", "video"])).default([]) });
type MeetingTriggerConfig = z.infer<typeof meetingTriggerConfig>;
const meetingFields = [
  { key: "spaceIds", type: "area" as const, label: { de: "Meeting-Bereiche", en: "Meeting spaces" }, help: { de: "Leer = alle Bereiche (IDs der Meeting-Bereiche).", en: "Empty = all spaces (meeting space ids)." } },
];
const meetingPayloadDoc = { "meeting.id": "meeting id", "meeting.title": "title", "meeting.kind": "protocol | audio | video", "meeting.status": "scheduled | live | ended", "meeting.spaceId": "space id", "meeting.spaceName": "space name", "meeting.hostId": "host user id", "meeting.href": "app-relative link" };
const meetingSample = { meeting: { id: "…", title: "Weekly sync", kind: "video", status: "live", spaceId: "…", spaceSlug: "community", spaceName: "Community", hostId: "…", href: "/meetings/community/…" } };
const matchesMeeting = (config: MeetingTriggerConfig, payload: Record<string, unknown>) => {
  const m = payload.meeting as { spaceId?: string; kind?: string } | undefined;
  if (!m) return false;
  if (config.spaceIds.length && !config.spaceIds.includes(m.spaceId ?? "")) return false;
  if (config.kinds.length && !config.kinds.includes(m.kind as never)) return false;
  return true;
};
registerTrigger<MeetingTriggerConfig>({ type: "meeting.started", labels: { name: { de: "Meeting gestartet", en: "Meeting started" }, description: { de: "Startet, wenn ein Meeting live geht (erste Person im Call).", en: "Fires when a meeting goes live (first person in the call)." } }, doc: "Fires when a meeting becomes live. Filter by spaceIds.", configSchema: meetingTriggerConfig, fields: meetingFields, payloadDoc: meetingPayloadDoc, samplePayload: meetingSample, matches: matchesMeeting, eventTypes: ["meeting.started"] });
registerTrigger<MeetingTriggerConfig>({ type: "meeting.ended", labels: { name: { de: "Meeting beendet", en: "Meeting ended" }, description: { de: "Startet, wenn ein Meeting beendet wurde.", en: "Fires when a meeting has ended." } }, doc: "Fires when a meeting ends (room closed). Filter by spaceIds.", configSchema: meetingTriggerConfig, fields: meetingFields, payloadDoc: meetingPayloadDoc, samplePayload: { meeting: { ...meetingSample.meeting, status: "ended" } }, matches: matchesMeeting, eventTypes: ["meeting.ended"] });
registerTrigger<MeetingTriggerConfig>({
  type: "meeting.recording.available",
  labels: { name: { de: "Aufzeichnung verfügbar", en: "Recording available" }, description: { de: "Startet, wenn der Audio-Mitschnitt eines Meetings bereitliegt (z. B. für Transkription/Zusammenfassung).", en: "Fires when a meeting's audio recording is ready (e.g. for transcription/summary)." } },
  doc: "Fires after the audio recording of a meeting has been imported. Payload adds mediaId, durationSeconds and recordingUrl (app-relative /api/files/<id>).",
  configSchema: meetingTriggerConfig,
  fields: meetingFields,
  payloadDoc: { ...meetingPayloadDoc, mediaId: "media file id", durationSeconds: "length in seconds", recordingUrl: "/api/files/<mediaId>" },
  samplePayload: { meeting: { ...meetingSample.meeting, status: "ended" }, mediaId: "…", durationSeconds: 1800, recordingUrl: "/api/files/…" },
  matches: matchesMeeting,
  eventTypes: ["meeting.recording.available"],
});

// ---------------------------------------------------------------------------
// form.submitted – a submission through a collection's public form (docs/externe-formulare.md)
// ---------------------------------------------------------------------------

const formSubmittedConfig = z.object({ areaIds: z.array(z.string().uuid()).default([]) });

registerTrigger<z.infer<typeof formSubmittedConfig>>({
  type: "form.submitted",
  labels: {
    name: { de: "Formular eingesandt", en: "Form submitted" },
    description: { de: "Startet, wenn jemand von außen über das öffentliche Formular einer Sammlung einen Eintrag einsendet.", en: "Fires when someone outside the community sends in an entry through a collection's public form." },
  },
  doc: "Fires for every submission through a collection's public form (the collection's external channel). The sender is anonymous: there is no user, trigger.content.authorId is null and anyone on the internet can cause a run – keep the steps cheap. Filter by collection. Answer the sender on the form with respond_to_submission, write into the new entry with update_entry, mail the sender with reply_to_submitter (only if the form allows it and the sender asked for it). The entry's content.created event also exists, but content triggers ignore it unless includeExternalOrigin is set – use this trigger instead.",
  configSchema: formSubmittedConfig,
  fields: [{ key: "areaIds", type: "area" as const, label: { de: "Sammlungen", en: "Collections" }, help: { de: "Leer = alle Sammlungen mit geöffnetem Formular.", en: "Empty = every collection with an open form." } }],
  payloadDoc: {
    ...contentPayloadDoc,
    "content.type": "always structured",
    "content.authorId": "always null (anonymous sender)",
    "submission.id": "uuid of the submission – pass it to respond_to_submission / reply_to_submitter",
    "submission.answers": "what the sender filled in, keyed by the template's element keys (e.g. submission.answers.description)",
    "submission.contact": "{ name, email } as entered, or null (personal data: do not copy it into entries)",
    "submission.mailConsent": "true when the sender asked to be answered by e-mail",
    "submission.pageUrl": "page the form was embedded in, or null",
    "form.id": "uuid of the form",
  },
  samplePayload: {
    content: { ...contentSample.content, type: "structured", title: "Dark mode for the dashboard", url: null, body: "## Description\n\nPlease add a dark mode.", areaName: "Feature requests", authorId: null, authorName: null, href: "/knowledge/feature-requests/…" },
    submission: { id: "00000000-0000-0000-0000-000000000000", answers: { description: "Please add a dark mode." }, contact: { name: "Jane Doe", email: "jane@example.com" }, mailConsent: true, pageUrl: "https://example.com/feedback" },
    form: { id: "00000000-0000-0000-0000-000000000000" },
    origin: { kind: "external" },
  },
  matches: (config, payload) => {
    const areaId = (payload.content as { areaId?: string } | undefined)?.areaId;
    return config.areaIds.length === 0 || config.areaIds.includes(areaId ?? "");
  },
  eventTypes: ["form.submitted"],
});
