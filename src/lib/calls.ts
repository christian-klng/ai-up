/**
 * Private calls (docs/private-calls.md): a meeting without a space that only its creator, the people
 * it invited, those who came through its link and the community's admins may see.
 *
 * Pure – no `next/*`, no database – so the rules can be tested and used in the worker.
 */

/** Upper bound for invited people per call (direct and through the link together). */
export const MAX_CALL_INVITEES = 25;
/** Titles go out in invitation mails, so they stay short. */
export const CALL_TITLE_MAX = 120;
/** Calls someone has started that are running at the same time. */
export const MAX_LIVE_CALLS_PER_USER = 1;
/** A call nobody ever entered is ended by the worker after this long. */
export const CALL_IDLE_EXPIRY_HOURS = 24;

export type CallRole = "member" | "admin";
export type CallMembershipStatus = "pending" | "active" | "suspended";

export function isPrivateCall(meeting: { spaceId: string | null }): boolean {
  return meeting.spaceId === null;
}

export function callHref(callId: string): string {
  return `/calls/${callId}`;
}

/**
 * What someone may do in a private call:
 * - `host`: the creator – rename, invite, end, delete (the invite link only as an admin)
 * - `admin`: a community admin who neither started nor was invited – see, join, end (moderation)
 * - `participant`: invited directly or through the link – see, join, hide from own history
 * - `none`: not visible at all (callers answer "not found")
 *
 * Only an active membership counts – a suspended member loses access at once, even to their own call.
 */
export type CallAccess = "host" | "admin" | "participant" | "none";

export function callAccess(input: { isCreator: boolean; invited: boolean; role: CallRole | null; membershipStatus: CallMembershipStatus | null }): CallAccess {
  if (input.membershipStatus !== "active") return "none";
  if (input.isCreator) return "host";
  if (input.role === "admin") return "admin";
  if (input.invited) return "participant";
  return "none";
}

export type CallPermissions = {
  view: boolean;
  join: boolean;
  /** end the call for everyone */
  end: boolean;
  rename: boolean;
  invite: boolean;
  /** start the call again after it ended */
  reopen: boolean;
  delete: boolean;
  /** remove from one's own history (call_invitees.hidden_at) */
  hide: boolean;
  /** switch the public invite link – only for the creator's own call, and only as an admin */
  manageLink: boolean;
};

export function callPermissions(access: CallAccess, role: CallRole | null): CallPermissions {
  const host = access === "host";
  const seen = access !== "none";
  return {
    view: seen,
    join: seen,
    end: host || access === "admin",
    rename: host,
    invite: host,
    reopen: host,
    delete: host,
    hide: access === "participant",
    manageLink: host && role === "admin",
  };
}

/** Title for a call started without one. */
export function defaultCallTitle(creatorName: string, locale: string): string {
  const name = creatorName.trim() || (locale === "en" ? "a member" : "einem Mitglied");
  return normalizeCallTitle(locale === "en" ? `Call with ${name}` : `Call von ${name}`);
}

/** Trims, collapses whitespace (the title goes into mail subjects) and cuts at CALL_TITLE_MAX. */
export function normalizeCallTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat.length > CALL_TITLE_MAX ? `${flat.slice(0, CALL_TITLE_MAX - 1).trimEnd()}…` : flat;
}

/**
 * State after the LiveKit room closed. A private call is over; a dated meeting too; an open room
 * (meeting without a date) is ready for the next call right away.
 */
export function statusAfterCall(meeting: { spaceId: string | null; startsAt: Date | null }): "ended" | "scheduled" {
  if (isPrivateCall(meeting) || meeting.startsAt) return "ended";
  return "scheduled";
}
