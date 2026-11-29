import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/server/db/client";
import { callInvitees, meetingParticipants, meetings, users, type Meeting } from "@/server/db/schema";
import { env } from "@/server/env";
import { logger } from "@/server/logger";
import { sendMail } from "@/server/mail/mailer";
import { callInviteMail, mailContext } from "@/server/mail/templates";
import { getRedis } from "@/server/redis";
import { getQueue } from "@/server/workflows/queue";
import { CALL_IDLE_EXPIRY_HOURS, callHref } from "@/lib/calls";
import type { Locale } from "@/i18n/config";
import { communityUrl, getMembership, loadCommunity } from "./communities";
import { createNotifications, localized } from "./notifications";

/**
 * What happens around an invitation to a private call (docs/private-calls.md 5.2, 5.6): the in-app
 * notification right away, the mail a few seconds later from the worker. Shared with the worker – no
 * `next/*` imports.
 */

/** Invitation mails one person may cause per day (title and name are their free text). */
export const CALL_INVITE_MAILS_PER_DAY = 50;
/** Short delay so someone who joins at once does not get a mail on top. */
const MAIL_DELAY_MS = 15_000;

export const CALL_INVITED_NOTIFICATION = "call.invited";

/**
 * Notifies freshly invited members (notification + realtime toast) and queues one mail each.
 * Best effort: an invitation never fails because Redis or the queue hiccuped.
 */
export async function announceCallInvitations(call: Pick<Meeting, "id" | "communityId" | "title">, inviter: { id: string; name: string }, userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  const recipients = await db.select({ id: users.id, locale: users.locale }).from(users).where(inArray(users.id, userIds));
  await createNotifications(
    recipients.map((r) => ({
      communityId: call.communityId,
      userId: r.id,
      type: CALL_INVITED_NOTIFICATION,
      title: localized(r.locale, { de: `${inviter.name} lädt dich zu einem Call ein`, en: `${inviter.name} invites you to a call` }),
      body: call.title,
      data: { href: callHref(call.id), callId: call.id, fromUserId: inviter.id },
    })),
  );
  for (const r of recipients) {
    try {
      await getQueue().add(
        "call-invite-mail",
        { kind: "call-invite-mail", meetingId: call.id, userId: r.id },
        // one job per call and person; mailed_at makes sure re-inviting never mails twice
        { jobId: `call-invite-${call.id}-${r.id}`, delay: MAIL_DELAY_MS, removeOnComplete: true, removeOnFail: 50 },
      );
    } catch (err) {
      logger.warn({ err, callId: call.id, userId: r.id }, "could not queue call invitation mail");
    }
  }
}

export type CallMailOutcome = "sent" | "gone" | "notInvited" | "alreadyMailed" | "alreadyJoined" | "limit";

/**
 * Worker side of the invitation mail. Everything is checked again at send time: the call may have
 * ended, the person may have been removed, suspended or may already be in the call.
 */
export async function sendCallInviteMail(callId: string, userId: string): Promise<CallMailOutcome> {
  const call = await db.query.meetings.findFirst({ where: and(eq(meetings.id, callId), isNull(meetings.spaceId), isNull(meetings.deletedAt)) });
  if (!call || call.status === "ended") return "gone";
  const invitee = await db.query.callInvitees.findFirst({ where: and(eq(callInvitees.meetingId, callId), eq(callInvitees.userId, userId)) });
  if (!invitee || invitee.source !== "direct") return "notInvited";
  if (invitee.mailedAt) return "alreadyMailed";
  const membership = await getMembership(call.communityId, userId);
  if (membership?.status !== "active") return "notInvited";

  const [joined] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(meetingParticipants)
    .where(and(eq(meetingParticipants.meetingId, callId), eq(meetingParticipants.userId, userId), gte(meetingParticipants.joinedAt, invitee.createdAt)));
  if (joined.n > 0) return "alreadyJoined";

  const inviterId = invitee.invitedBy ?? call.createdBy;
  if (inviterId && !(await withinDailyLimit(inviterId))) {
    logger.warn({ callId, inviterId }, "call invitation mail limit reached");
    return "limit";
  }

  // Claim before sending: two workers racing on the same row send at most one mail.
  const claimed = await db
    .update(callInvitees)
    .set({ mailedAt: new Date() })
    .where(and(eq(callInvitees.meetingId, callId), eq(callInvitees.userId, userId), isNull(callInvitees.mailedAt)))
    .returning({ userId: callInvitees.userId });
  if (!claimed.length) return "alreadyMailed";

  const [recipient, inviter, community] = await Promise.all([
    db.query.users.findFirst({ where: eq(users.id, userId), columns: { email: true, locale: true } }),
    inviterId ? db.query.users.findFirst({ where: eq(users.id, inviterId), columns: { name: true } }) : undefined,
    loadCommunity(call.communityId),
  ]);
  if (!recipient || !community) return "gone";
  const locale = (recipient.locale === "en" ? "en" : "de") as Locale;
  const url = await communityUrl(community, callHref(call.id));
  try {
    await sendMail(callInviteMail(mailContext(community, locale), recipient.email, { inviterName: inviter?.name ?? community.name, title: call.title, live: call.status === "live", url }));
  } catch (err) {
    // Give the slot back so a later invitation may try again.
    await db.update(callInvitees).set({ mailedAt: null }).where(and(eq(callInvitees.meetingId, callId), eq(callInvitees.userId, userId)));
    throw err;
  }
  return "sent";
}

async function withinDailyLimit(inviterId: string): Promise<boolean> {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: env.APP_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const key = `aiup:call-mail:${inviterId}:${day}`;
  const redis = getRedis();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 26 * 3600);
  return count <= CALL_INVITE_MAILS_PER_DAY;
}

/**
 * Daily sweep: a private call that sat in "ready" for a day without anyone in it is over. Covers
 * calls nobody ever entered and calls reopened and then forgotten (`updated_at` moves on every
 * change, including webhook updates while people are in it).
 */
export async function expireIdleCalls(): Promise<number> {
  const cutoff = new Date(Date.now() - CALL_IDLE_EXPIRY_HOURS * 3600_000);
  const rows = await db
    .update(meetings)
    .set({ status: "ended", endedAt: new Date() })
    .where(and(isNull(meetings.spaceId), isNull(meetings.deletedAt), eq(meetings.status, "scheduled"), lt(meetings.updatedAt, cutoff)))
    .returning();
  if (rows.length) {
    const { broadcastMeeting } = await import("@/server/meetings/broadcast");
    for (const m of rows) await broadcastMeeting(m).catch(() => {});
  }
  return rows.length;
}
