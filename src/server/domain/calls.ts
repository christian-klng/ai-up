import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/server/db/client";
import { auditLog, callInvitees, communityMembers, meetingParticipants, meetings, users, type CallInviteSource, type Meeting } from "@/server/db/schema";
import { MAX_CALL_INVITEES, MAX_LIVE_CALLS_PER_USER, callAccess, callPermissions, defaultCallTitle, normalizeCallTitle, type CallAccess, type CallPermissions } from "@/lib/calls";
import { getMembership } from "./communities";

/**
 * Private calls (docs/private-calls.md): meetings without a space. This module is the **only** way to
 * read them – every other meeting query joins the space and so never sees them. Every function takes
 * the community explicitly and answers `undefined` for a call outside it or out of the caller's reach
 * (same as "not found", no enumeration).
 *
 * Shared with the worker: no `next/*` imports.
 */

type PersonRef = { id: string; name: string; avatarMediaId: string | null };

export type CallView = Meeting & {
  creator: PersonRef | null;
  access: Exclude<CallAccess, "none">;
  permissions: CallPermissions;
};

export type CallListItem = Meeting & {
  creator: PersonRef | null;
  /** how the viewer is connected to the call */
  relation: "created" | CallInviteSource | "admin";
};

export class CallError extends Error {
  constructor(public readonly code: "forbidden" | "notFound" | "tooManyInvitees" | "tooManyLiveCalls" | "invalidInvitee") {
    super(`call: ${code}`);
    this.name = "CallError";
  }
}

const isCall = (communityId: string) => and(eq(meetings.communityId, communityId), isNull(meetings.spaceId), isNull(meetings.deletedAt));

/** Unscoped lookup of a private call row (no access check) – for paths that already checked access. */
async function loadCall(communityId: string, callId: string): Promise<Meeting | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return undefined;
  return db.query.meetings.findFirst({ where: and(eq(meetings.id, callId), isCall(communityId)) });
}

async function accessOf(communityId: string, call: Pick<Meeting, "id" | "createdBy">, userId: string): Promise<{ access: CallAccess; permissions: CallPermissions }> {
  const [membership, invitee] = await Promise.all([
    getMembership(communityId, userId),
    db.query.callInvitees.findFirst({ where: and(eq(callInvitees.meetingId, call.id), eq(callInvitees.userId, userId)), columns: { userId: true } }),
  ]);
  const role = membership?.role ?? null;
  const access = callAccess({ isCreator: call.createdBy === userId, invited: !!invitee, role, membershipStatus: membership?.status ?? null });
  return { access, permissions: callPermissions(access, role) };
}

/** The call as `userId` may see it, or undefined when it does not exist here or is out of reach. */
export async function getCallForUser(communityId: string, callId: string, userId: string): Promise<CallView | undefined> {
  const call = await loadCall(communityId, callId);
  if (!call) return undefined;
  const { access, permissions } = await accessOf(communityId, call, userId);
  if (access === "none") return undefined;
  const creator = call.createdBy ? await db.query.users.findFirst({ where: eq(users.id, call.createdBy), columns: { id: true, name: true, avatarMediaId: true } }) : undefined;
  return { ...call, creator: creator ?? null, access, permissions };
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export type CallSection = "live" | "ready" | "history";

function sectionCondition(section: CallSection): SQL {
  if (section === "live") return eq(meetings.status, "live");
  if (section === "ready") return eq(meetings.status, "scheduled");
  return eq(meetings.status, "ended");
}

/** Order: live/ready newest first by creation, history by when it ended. */
function sectionOrder(section: CallSection) {
  return section === "history" ? [desc(sql`coalesce(${meetings.endedAt}, ${meetings.createdAt})`)] : [desc(meetings.createdAt)];
}

/**
 * The calls `userId` started or was invited to (and did not hide), for "Meine Calls". The viewer's
 * own membership is not checked here – callers are behind `requireUser()` in this community.
 */
export async function listCallsForUser(communityId: string, userId: string, opts: { section: CallSection; limit?: number; offset?: number }): Promise<CallListItem[]> {
  const mine = eq(meetings.createdBy, userId);
  const invited = exists(
    db
      .select({ one: sql`1` })
      .from(callInvitees)
      .where(and(eq(callInvitees.meetingId, meetings.id), eq(callInvitees.userId, userId), isNull(callInvitees.hiddenAt))),
  );
  const rows = await db
    .select({
      m: meetings,
      creator: { id: users.id, name: users.name, avatarMediaId: users.avatarMediaId },
      source: sql<CallInviteSource | null>`(select ci.source from ${callInvitees} ci where ci.meeting_id = ${meetings}."id" and ci.user_id = ${userId})`,
    })
    .from(meetings)
    .leftJoin(users, eq(users.id, meetings.createdBy))
    .where(and(isCall(communityId), sectionCondition(opts.section), or(mine, invited)))
    .orderBy(...sectionOrder(opts.section))
    .limit(opts.limit ?? 50)
    .offset(opts.offset ?? 0);
  return rows.map((r) => ({ ...r.m, creator: r.creator?.id ? r.creator : null, relation: r.m.createdBy === userId ? "created" : (r.source ?? "direct") }));
}

/** Every private call of the community – for the admin overview. Callers check the admin role. */
export async function listCallsForAdmin(communityId: string, opts: { section?: CallSection; limit?: number; offset?: number } = {}): Promise<(CallListItem & { inviteeCount: number })[]> {
  const rows = await db
    .select({
      m: meetings,
      creator: { id: users.id, name: users.name, avatarMediaId: users.avatarMediaId },
      inviteeCount: sql<number>`(select count(*)::int from ${callInvitees} ci where ci.meeting_id = ${meetings}."id")`,
    })
    .from(meetings)
    .leftJoin(users, eq(users.id, meetings.createdBy))
    .where(and(isCall(communityId), opts.section ? sectionCondition(opts.section) : undefined))
    .orderBy(sql`case ${meetings.status} when 'live' then 0 when 'scheduled' then 1 else 2 end`, desc(sql`coalesce(${meetings.endedAt}, ${meetings.createdAt})`))
    .limit(opts.limit ?? 100)
    .offset(opts.offset ?? 0);
  return rows.map((r) => ({ ...r.m, creator: r.creator?.id ? r.creator : null, relation: "admin" as const, inviteeCount: r.inviteeCount }));
}

/** Whether a call `userId` started or was invited to is running – the sidebar's live dot. */
export async function hasLiveCallForUser(communityId: string, userId: string): Promise<boolean> {
  return (await listCallsForUser(communityId, userId, { section: "live", limit: 1 })).length > 0;
}

export type CallInviteeView = { userId: string; name: string; avatarMediaId: string | null; source: CallInviteSource; createdAt: Date };

export async function listCallInvitees(callId: string): Promise<CallInviteeView[]> {
  return db
    .select({ userId: callInvitees.userId, name: users.name, avatarMediaId: users.avatarMediaId, source: callInvitees.source, createdAt: callInvitees.createdAt })
    .from(callInvitees)
    .innerJoin(users, eq(users.id, callInvitees.userId))
    .where(eq(callInvitees.meetingId, callId))
    .orderBy(asc(callInvitees.createdAt));
}

/**
 * Everyone who should hear about state changes of a call (realtime `call.updated`): the creator and
 * all invitees. Admins are deliberately not included – their overview reloads on its own.
 */
export async function callAudience(callId: string): Promise<string[]> {
  const call = await db.query.meetings.findFirst({ where: eq(meetings.id, callId), columns: { createdBy: true } });
  const invitees = await db.select({ userId: callInvitees.userId }).from(callInvitees).where(eq(callInvitees.meetingId, callId));
  return [...new Set([call?.createdBy, ...invitees.map((i) => i.userId)].filter((id): id is string => !!id))];
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type CreateCallInput = { title?: string | null; inviteeIds?: string[] };

/**
 * Starts a private call: a video meeting without a space, no recording (docs/private-calls.md, v1),
 * no domain event (workflows must not see private calls). Returns the newly invited user ids so the
 * caller can notify them.
 */
export async function createCall(communityId: string, creator: { id: string; name: string; locale: string }, input: CreateCallInput = {}): Promise<{ call: Meeting; invited: string[] }> {
  const membership = await getMembership(communityId, creator.id);
  if (membership?.status !== "active") throw new CallError("forbidden");

  const [{ live }] = await db
    .select({ live: sql<number>`count(*)::int` })
    .from(meetings)
    .where(and(isCall(communityId), eq(meetings.createdBy, creator.id), eq(meetings.status, "live")));
  if (live >= MAX_LIVE_CALLS_PER_USER) throw new CallError("tooManyLiveCalls");

  const inviteeIds = await validInvitees(communityId, creator.id, input.inviteeIds ?? []);
  if (inviteeIds.length > MAX_CALL_INVITEES) throw new CallError("tooManyInvitees");

  const title = normalizeCallTitle(input.title ?? "") || defaultCallTitle(creator.name, creator.locale);
  const call = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(meetings)
      .values({ communityId, spaceId: null, title, kind: "video", status: "scheduled", startsAt: null, hostId: creator.id, createdBy: creator.id, recordingEnabled: false })
      .returning();
    const [withRoom] = await tx.update(meetings).set({ roomName: `m-${row.id}` }).where(eq(meetings.id, row.id)).returning();
    if (inviteeIds.length) await tx.insert(callInvitees).values(inviteeIds.map((userId) => ({ meetingId: row.id, userId, source: "direct" as const, invitedBy: creator.id })));
    await tx.insert(auditLog).values({ communityId, actorId: creator.id, action: "call.created", targetType: "meeting", targetId: row.id, details: { title, invitees: inviteeIds.length } });
    return withRoom;
  });
  return { call, invited: inviteeIds };
}

/**
 * Of the given ids, the ones that may be invited: active members of this community, no bots, not the
 * creator. Unknown or foreign ids are dropped silently rather than revealing who exists.
 */
async function validInvitees(communityId: string, creatorId: string, ids: string[]): Promise<string[]> {
  const wanted = [...new Set(ids)].filter((id) => id && id !== creatorId);
  if (!wanted.length) return [];
  const rows = await db
    .select({ id: users.id })
    .from(communityMembers)
    .innerJoin(users, eq(users.id, communityMembers.userId))
    .where(and(eq(communityMembers.communityId, communityId), eq(communityMembers.status, "active"), eq(users.isBot, false), inArray(communityMembers.userId, wanted)));
  return rows.map((r) => r.id);
}

/**
 * Invites members to a call (host only). Already invited people are left as they are – except that a
 * call they had hidden shows up again. Returns the newly invited ids.
 */
export async function inviteToCall(communityId: string, callId: string, actorId: string, userIds: string[]): Promise<string[]> {
  const call = await loadCall(communityId, callId);
  if (!call) throw new CallError("notFound");
  const { permissions } = await accessOf(communityId, call, actorId);
  if (!permissions.invite) throw new CallError(permissions.view ? "forbidden" : "notFound");
  if (call.status === "ended") throw new CallError("forbidden");

  const ids = await validInvitees(communityId, call.createdBy ?? actorId, userIds);
  if (!ids.length) return [];
  const existing = await db.select({ userId: callInvitees.userId }).from(callInvitees).where(eq(callInvitees.meetingId, callId));
  const known = new Set(existing.map((e) => e.userId));
  const fresh = ids.filter((id) => !known.has(id));
  if (known.size + fresh.length > MAX_CALL_INVITEES) throw new CallError("tooManyInvitees");

  await db.transaction(async (tx) => {
    if (fresh.length) await tx.insert(callInvitees).values(fresh.map((userId) => ({ meetingId: callId, userId, source: "direct" as const, invitedBy: actorId }))).onConflictDoNothing();
    const again = ids.filter((id) => known.has(id));
    if (again.length) await tx.update(callInvitees).set({ hiddenAt: null }).where(and(eq(callInvitees.meetingId, callId), inArray(callInvitees.userId, again), isNotNull(callInvitees.hiddenAt)));
    if (fresh.length) await tx.insert(auditLog).values({ communityId, actorId, action: "call.invited", targetType: "meeting", targetId: callId, details: { title: call.title, userIds: fresh } });
  });
  return fresh;
}

/**
 * Records someone who came through the call's invite link (docs/private-calls.md 6, phase 3). The
 * caller has already made them an active member. Idempotent; a hidden call shows up again.
 */
export async function addLinkInvitee(communityId: string, callId: string, userId: string, invitedBy: string | null): Promise<void> {
  const call = await loadCall(communityId, callId);
  if (!call || call.createdBy === userId) return;
  await db
    .insert(callInvitees)
    .values({ meetingId: callId, userId, source: "link", invitedBy })
    .onConflictDoUpdate({ target: [callInvitees.meetingId, callInvitees.userId], set: { hiddenAt: null } });
}

/** Takes someone off the call (host only). They lose access at once; a running session is not cut. */
export async function removeCallInvitee(communityId: string, callId: string, actorId: string, userId: string): Promise<boolean> {
  const call = await loadCall(communityId, callId);
  if (!call) return false;
  if (!(await accessOf(communityId, call, actorId)).permissions.invite) return false;
  const removed = await db.delete(callInvitees).where(and(eq(callInvitees.meetingId, callId), eq(callInvitees.userId, userId))).returning({ userId: callInvitees.userId });
  if (removed.length) await db.insert(auditLog).values({ communityId, actorId, action: "call.invitee_removed", targetType: "meeting", targetId: callId, details: { userId } });
  return removed.length > 0;
}

export async function renameCall(communityId: string, callId: string, actorId: string, title: string): Promise<Meeting | undefined> {
  const call = await loadCall(communityId, callId);
  if (!call || !(await accessOf(communityId, call, actorId)).permissions.rename) return undefined;
  const next = normalizeCallTitle(title);
  if (!next) return undefined;
  const [row] = await db.update(meetings).set({ title: next }).where(eq(meetings.id, callId)).returning();
  return row;
}

/** Soft delete (host only); the call disappears for everyone, including admins. */
export async function deleteCall(communityId: string, callId: string, actorId: string): Promise<Meeting | undefined> {
  const call = await loadCall(communityId, callId);
  if (!call || !(await accessOf(communityId, call, actorId)).permissions.delete) return undefined;
  const [row] = await db.update(meetings).set({ deletedAt: new Date() }).where(and(eq(meetings.id, callId), isNull(meetings.deletedAt))).returning();
  if (row) await db.insert(auditLog).values({ communityId, actorId, action: "call.deleted", targetType: "meeting", targetId: callId, details: { title: call.title } });
  return row;
}

/** "Remove from my history" for an invitee; the creator deletes instead. */
export async function hideCallForUser(communityId: string, callId: string, userId: string): Promise<boolean> {
  const call = await loadCall(communityId, callId);
  if (!call) return false;
  const rows = await db
    .update(callInvitees)
    .set({ hiddenAt: new Date() })
    .where(and(eq(callInvitees.meetingId, callId), eq(callInvitees.userId, userId), isNull(callInvitees.hiddenAt)))
    .returning({ userId: callInvitees.userId });
  return rows.length > 0;
}

/** People who took part in a call (from the webhook log), one entry per person, first join first. */
export async function listCallAttendees(callId: string): Promise<PersonRef[]> {
  const rows = await db
    .selectDistinctOn([meetingParticipants.userId], { id: users.id, name: users.name, avatarMediaId: users.avatarMediaId, joinedAt: meetingParticipants.joinedAt })
    .from(meetingParticipants)
    .innerJoin(users, eq(users.id, meetingParticipants.userId))
    .where(and(eq(meetingParticipants.meetingId, callId), ne(users.isBot, true)))
    .orderBy(meetingParticipants.userId, asc(meetingParticipants.joinedAt));
  return rows.sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime()).map(({ id, name, avatarMediaId }) => ({ id, name, avatarMediaId }));
}
