import { logger } from "@/server/logger";

/**
 * Domain event bus. Phase 2: in-process handlers + structured log.
 * Phase 3 adds Redis fan-out for realtime (SSE), Phase 5 subscribes the workflow engine (triggers).
 * Keep every domain event flowing through `emitDomainEvent` so later phases only add handlers.
 */
/** Where an event came from – workflows tag their own side effects so triggers can avoid loops. */
export type EventOrigin =
  | { kind: "user" }
  | { kind: "workflow"; runId: string; workflowId: string; depth: number }
  /** A tool call of an AI agent, acting for `userId` (see docs/ki-agenten.md 1.5) */
  | { kind: "agent"; threadId: string; agentId: string; userId: string }
  /** Someone outside the community, through a collection's public form (docs/externe-formulare.md) */
  | { kind: "external"; formId: string; submissionId: string }
  | { kind: "system" };

export type ContentEventPayload = {
  content: {
    id: string;
    type: string;
    title: string;
    url: string | null;
    body: string | null;
    areaId: string;
    areaSlug: string;
    areaName: string;
    areaPurpose: string;
    authorId: string | null;
    authorName: string | null;
    versionNo: number;
    href: string;
  };
  /** user id who caused the event (author/editor) */
  actorId: string | null;
  origin: EventOrigin;
};

/** An added upvote: the entry as in content.* events, its vote count after the vote and who voted. */
export type ContentVotedPayload = ContentEventPayload & { votes: number; voter: { id: string; name: string } };

/** A submission through a collection's public form (docs/externe-formulare.md). */
export type FormSubmittedPayload = {
  content: ContentEventPayload["content"];
  submission: {
    id: string;
    /** what the sender filled in, by element key of the template */
    answers: Record<string, unknown>;
    /** null when the form does not ask or the sender left both fields empty */
    contact: { name: string | null; email: string | null } | null;
    /** the sender agreed to be answered by e-mail */
    mailConsent: boolean;
    pageUrl: string | null;
  };
  form: { id: string };
  actorId: null;
  origin: EventOrigin;
};

export type DomainEventMap = {
  "content.created": ContentEventPayload;
  "form.submitted": FormSubmittedPayload;
  "content.updated": ContentEventPayload;
  "content.deleted": { contentId: string; areaId: string; actorId: string };
  /** A member upvoted an entry (feature voting, src/server/domain/votes.ts); withdrawn votes emit nothing */
  "content.voted": ContentVotedPayload;
  /** An LLM call failed – lets an admin build an alerting workflow (see llm/errors.ts) */
  "llm.error": LlmErrorPayload;
  "member.registered": MemberEventPayload;
  "member.approved": MemberEventPayload;
  "notification.created": { userId: string; notificationId: string };
  "question.answered": QuestionAnsweredPayload;
  "meeting.created": { meeting: MeetingEventMeeting; actorId: string | null; origin: EventOrigin };
  "meeting.started": { meeting: MeetingEventMeeting; actorId: string | null; origin: EventOrigin };
  "meeting.ended": { meeting: MeetingEventMeeting; actorId: string | null; origin: EventOrigin };
  "meeting.recording.available": { meeting: MeetingEventMeeting; mediaId: string; recordingUrl: string; durationSeconds: number | null; actorId: string | null; origin: EventOrigin };
};

export type LlmErrorPayload = {
  provider: { id: string; name: string; kind: string };
  model: string;
  /** HTTP status when the provider answered, else null (timeout, DNS, …) */
  status: number | null;
  message: string;
  /** which part of the app was calling */
  source: "workflow" | "evaluation" | "agent" | "transcribe";
  sourceId: string | null;
  href: string | null;
  actorId: string | null;
  origin: EventOrigin;
};

export type MeetingEventMeeting = { id: string; title: string; kind: string; status: string; spaceId: string; spaceSlug: string; spaceName: string; hostId: string | null; href: string };

export type MemberEventPayload = {
  user: { id: string; name: string; email: string; locale: string; registrationMessage: string | null };
  /** app-relative link: pending list (registered) resp. member profile (approved) */
  href: string;
  /** set when the account was created through a meeting invite link (activated immediately) */
  invite: { id: string; meetingId: string; meetingTitle: string; meetingHref: string } | null;
  /** registering user (registered) resp. approving admin (approved) */
  actorId: string | null;
  origin: EventOrigin;
};

export type QuestionAnsweredPayload = {
  question: { id: string; key: string; title: string; workflowId: string | null; fields: unknown[] };
  response: { answers: Record<string, unknown>; answeredAt: string };
  user: { id: string; name: string };
  stats: { responses: number; distribution: Record<string, Record<string, number>> };
  actorId: string;
  origin: EventOrigin;
};

export type DomainEventType = keyof DomainEventMap;
export type DomainEvent<T extends DomainEventType = DomainEventType> = {
  type: T;
  /**
   * The community the event happened in. It lives in the envelope rather than in every payload so
   * the dispatcher can filter without knowing the payload shape – and so TypeScript forces every
   * call site to say which tenant it means.
   */
  communityId: string;
  payload: DomainEventMap[T];
  at: string;
};

type Handler<T extends DomainEventType> = (event: DomainEvent<T>) => void | Promise<void>;

const handlers = new Map<DomainEventType, Set<Handler<DomainEventType>>>();

export function onDomainEvent<T extends DomainEventType>(type: T, handler: Handler<T>): () => void {
  const set = handlers.get(type) ?? new Set();
  set.add(handler as Handler<DomainEventType>);
  handlers.set(type, set);
  return () => set.delete(handler as Handler<DomainEventType>);
}

/** Emits an event; handlers run asynchronously and never block or fail the caller. */
export function emitDomainEvent<T extends DomainEventType>(type: T, communityId: string, payload: DomainEventMap[T]): void {
  const event: DomainEvent<T> = { type, communityId, payload, at: new Date().toISOString() };
  logger.debug({ event: type, communityId, payload }, "domain event");
  const set = handlers.get(type);
  if (set) {
    for (const h of set) {
      Promise.resolve()
        .then(() => h(event as DomainEvent<DomainEventType>))
        .catch((err) => logger.error({ err, event: type }, "domain event handler failed"));
    }
  }
  // Workflow triggers: dispatched through a dynamic import (avoids the import cycle dispatch → domain → bus
  // and does not depend on process-level listener registration, which is fragile across bundles).
  void import("@/server/workflows/dispatch")
    .then((m) => m.dispatchEvent(event as DomainEvent<DomainEventType>))
    .catch((err) => logger.error({ err, event: type }, "workflow dispatch failed"));
}
