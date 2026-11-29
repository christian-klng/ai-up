import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { meetingSpaces, type Meeting } from "@/server/db/schema";
import { callAudience } from "@/server/domain/calls";
import { emitDomainEvent, type DomainEventMap, type MeetingEventMeeting } from "@/server/events/bus";
import { publishToCommunity, publishToUsers } from "@/server/realtime/publish";
import { isPrivateCall } from "@/lib/calls";

/**
 * Where meeting state changes go. Webhooks and egress callbacks have no session, so the community
 * comes from the meeting row itself.
 *
 * Private calls (docs/private-calls.md) never reach the whole community: their realtime update goes
 * to the creator and the invitees only, and they emit no domain events – a workflow on
 * `meeting.started` would otherwise post the title of a private call into a channel.
 */
export async function broadcastMeeting(m: Meeting): Promise<void> {
  if (isPrivateCall(m)) {
    await publishToUsers(await callAudience(m.id), "call.updated", { communityId: m.communityId, callId: m.id, status: m.status, participantCount: m.participantCount });
    return;
  }
  const space = await db.query.meetingSpaces.findFirst({ where: eq(meetingSpaces.id, m.spaceId!), columns: { slug: true } });
  if (!space) return;
  await publishToCommunity(m.communityId, "meeting.updated", { meetingId: m.id, spaceId: m.spaceId!, spaceSlug: space.slug, status: m.status, participantCount: m.participantCount, recordingStatus: m.recordingStatus });
}

/** The meeting as workflows see it, or null for a private call (which workflows never see). */
export async function meetingEventPayload(m: Meeting): Promise<MeetingEventMeeting | null> {
  if (isPrivateCall(m)) return null;
  const space = await db.query.meetingSpaces.findFirst({ where: eq(meetingSpaces.id, m.spaceId!) });
  if (!space) return null;
  return { id: m.id, title: m.title, kind: m.kind, status: m.status, spaceId: space.id, spaceSlug: space.slug, spaceName: space.name, hostId: m.hostId, href: `/meetings/${space.slug}/${m.id}` };
}

type MeetingEventType = "meeting.created" | "meeting.started" | "meeting.ended" | "meeting.recording.available";

/** Emits a `meeting.*` domain event – a no-op for private calls. */
export async function emitMeetingEvent<T extends MeetingEventType>(type: T, m: Meeting, rest: Omit<DomainEventMap[T], "meeting">, patch: Partial<MeetingEventMeeting> = {}): Promise<void> {
  const meeting = await meetingEventPayload(m);
  if (!meeting) return;
  emitDomainEvent(type, m.communityId, { ...rest, meeting: { ...meeting, ...patch } } as DomainEventMap[T]);
}
