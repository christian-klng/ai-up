"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertUser } from "@/server/auth/session";
import { announceCallInvitations } from "@/server/domain/call-invitations";
import { CallError, createCall, deleteCall, getCallForUser, hideCallForUser, inviteToCall, removeCallInvitee, renameCall } from "@/server/domain/calls";
import { getLiveKitConfig } from "@/server/domain/integrations";
import { setInviteEnabled } from "@/server/domain/invites";
import { listActiveMembers } from "@/server/domain/users";
import { CALL_TITLE_MAX, MAX_CALL_INVITEES, callHref } from "@/lib/calls";
import type { JoinResult } from "./meetings";

/**
 * Private calls (docs/private-calls.md). Every action works in the caller's active community and
 * goes through `domain/calls.ts`, which decides access; a call out of reach answers like a missing one.
 */

export type CallActionError = "forbidden" | "notFound" | "notConfigured" | "tooManyInvitees" | "tooManyLiveCalls" | "invalid" | "unexpected";
export type CallActionResult<T = object> = ({ ok: true } & T) | { ok: false; code: CallActionError };

function fail(err: unknown): { ok: false; code: CallActionError } {
  if (err instanceof CallError) return { ok: false, code: err.code === "invalidInvitee" ? "invalid" : err.code };
  return { ok: false, code: "unexpected" };
}

function refresh(callId?: string) {
  revalidatePath("/", "layout");
  if (callId) revalidatePath(callHref(callId));
}

const ids = z.array(z.string().min(1).max(100)).max(MAX_CALL_INVITEES);

export async function createCallAction(input: { title?: string; inviteeIds?: string[] }): Promise<CallActionResult<{ callId: string }>> {
  const user = await assertUser();
  const parsed = z.object({ title: z.string().max(CALL_TITLE_MAX * 2).optional(), inviteeIds: ids.optional() }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid" };
  const lk = await getLiveKitConfig();
  if (!lk?.enabled) return { ok: false, code: "notConfigured" };
  try {
    const { call, invited } = await createCall(user.communityId, { id: user.id, name: user.name, locale: user.locale }, parsed.data);
    await announceCallInvitations(call, user, invited);
    refresh(call.id);
    return { ok: true, callId: call.id };
  } catch (err) {
    return fail(err);
  }
}

export async function inviteToCallAction(input: { callId: string; userIds: string[] }): Promise<CallActionResult<{ invited: number }>> {
  const user = await assertUser();
  const parsed = z.object({ callId: z.string().uuid(), userIds: ids.min(1) }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid" };
  try {
    const fresh = await inviteToCall(user.communityId, parsed.data.callId, user.id, parsed.data.userIds);
    const call = await getCallForUser(user.communityId, parsed.data.callId, user.id);
    if (call && fresh.length) await announceCallInvitations(call, user, fresh);
    refresh(parsed.data.callId);
    return { ok: true, invited: fresh.length };
  } catch (err) {
    return fail(err);
  }
}

export async function removeCallInviteeAction(input: { callId: string; userId: string }): Promise<CallActionResult> {
  const user = await assertUser();
  const parsed = z.object({ callId: z.string().uuid(), userId: z.string().min(1).max(100) }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid" };
  if (!(await removeCallInvitee(user.communityId, parsed.data.callId, user.id, parsed.data.userId))) return { ok: false, code: "forbidden" };
  refresh(parsed.data.callId);
  return { ok: true };
}

export async function renameCallAction(input: { callId: string; title: string }): Promise<CallActionResult> {
  const user = await assertUser();
  const parsed = z.object({ callId: z.string().uuid(), title: z.string().trim().min(1).max(CALL_TITLE_MAX * 2) }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid" };
  if (!(await renameCall(user.communityId, parsed.data.callId, user.id, parsed.data.title))) return { ok: false, code: "forbidden" };
  refresh(parsed.data.callId);
  return { ok: true };
}

/** Ends the call for everyone – the creator, or an admin as moderation. */
export async function endCallAction(callId: string): Promise<CallActionResult> {
  const user = await assertUser();
  const call = await getCallForUser(user.communityId, z.string().uuid().parse(callId), user.id);
  if (!call) return { ok: false, code: "notFound" };
  if (!call.permissions.end) return { ok: false, code: "forbidden" };
  const { endRoom, markMeetingEnded } = await import("@/server/meetings/livekit");
  await endRoom(call);
  await markMeetingEnded(call.id);
  refresh(call.id);
  return { ok: true };
}

/** Starts an ended call again – same invitees, same history entry. */
export async function reopenCallAction(callId: string): Promise<CallActionResult> {
  const user = await assertUser();
  const call = await getCallForUser(user.communityId, z.string().uuid().parse(callId), user.id);
  if (!call) return { ok: false, code: "notFound" };
  if (!call.permissions.reopen) return { ok: false, code: "forbidden" };
  const { reopenMeeting } = await import("@/server/meetings/livekit");
  await reopenMeeting(call.id);
  refresh(call.id);
  return { ok: true };
}

export async function deleteCallAction(callId: string): Promise<CallActionResult> {
  const user = await assertUser();
  const call = await getCallForUser(user.communityId, z.string().uuid().parse(callId), user.id);
  if (!call) return { ok: false, code: "notFound" };
  if (!call.permissions.delete) return { ok: false, code: "forbidden" };
  if (call.status === "live") {
    const { endRoom, markMeetingEnded } = await import("@/server/meetings/livekit");
    await endRoom(call);
    await markMeetingEnded(call.id);
  }
  await deleteCall(user.communityId, call.id, user.id);
  refresh();
  return { ok: true };
}

export async function hideCallAction(callId: string): Promise<CallActionResult> {
  const user = await assertUser();
  if (!(await hideCallForUser(user.communityId, z.string().uuid().parse(callId), user.id))) return { ok: false, code: "notFound" };
  refresh();
  return { ok: true };
}

/** LiveKit token for a private call; host and admins get room-admin rights (moderation). */
export async function joinCallAction(callId: string): Promise<JoinResult> {
  const user = await assertUser();
  const call = await getCallForUser(user.communityId, z.string().uuid().parse(callId), user.id);
  if (!call || !call.permissions.join) return { ok: false, error: "notFound" };
  if (call.status === "ended") return { ok: false, error: "ended" };
  const { createMeetingToken, LiveKitNotConfiguredError } = await import("@/server/meetings/livekit");
  try {
    const isHost = call.permissions.end;
    const t = await createMeetingToken(call, user, isHost);
    return { ok: true, ...t, isHost };
  } catch (err) {
    if (err instanceof LiveKitNotConfiguredError) return { ok: false, error: "notConfigured" };
    throw err;
  }
}

export type CallMemberOption = { id: string; name: string; avatarMediaId: string | null };

/** Active members to invite (without oneself and bots), filtered by name. */
export async function searchCallMembersAction(query: string): Promise<CallMemberOption[]> {
  const user = await assertUser();
  const q = z.string().max(100).catch("").parse(query).trim();
  const rows = await listActiveMembers(user.communityId, q || undefined);
  return rows
    .filter((m) => m.id !== user.id)
    .slice(0, 20)
    .map((m) => ({ id: m.id, name: m.name, avatarMediaId: m.avatarMediaId }));
}

/**
 * The public invite link of a private call (docs/private-calls.md 6): only for the creator, and only
 * while they are an admin – coming through it makes people members of the community.
 */
export async function setCallInviteEnabledAction(input: { callId: string; enabled: boolean }): Promise<{ ok: true; url: string; enabled: boolean } | { ok: false; code: CallActionError }> {
  const user = await assertUser();
  const parsed = z.object({ callId: z.string().uuid(), enabled: z.boolean() }).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid" };
  const call = await getCallForUser(user.communityId, parsed.data.callId, user.id);
  if (!call) return { ok: false, code: "notFound" };
  if (!call.permissions.manageLink) return { ok: false, code: "forbidden" };
  if (parsed.data.enabled && call.status === "ended") return { ok: false, code: "forbidden" };
  const invite = await setInviteEnabled(call.id, parsed.data.enabled, user.id);
  refresh(call.id);
  return { ok: true, url: invite.url, enabled: invite.enabled };
}
