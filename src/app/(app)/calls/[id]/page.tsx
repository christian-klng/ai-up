import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";
import { ArrowLeft, Clock, Lock, Users } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { getCallForUser, listCallAttendees, listCallInvitees } from "@/server/domain/calls";
import { getLiveKitConfig } from "@/server/domain/integrations";
import { getMeetingInvite } from "@/server/domain/invites";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { UserAvatar } from "@/components/shell/user-avatar";
import { MeetingStatusBadge } from "@/components/meetings/meeting-badges";
import { MeetingLayout } from "@/components/meetings/meeting-detail";
import { CallMenu, CallPrimaryActions, RemoveInviteeButton } from "@/components/calls/call-actions";
import { CallLinkButton, InviteToCallDialog } from "@/components/calls/call-dialogs";
import { callMinutes } from "@/components/calls/call-list";

export async function generateMetadata({ params }: PageProps<"/calls/[id]">): Promise<Metadata> {
  const { id } = await params;
  const user = await requireUser();
  const call = await getCallForUser(user.communityId, id, user.id);
  return call ? { title: call.title } : {};
}

/** Details of a private call: who started it, who is invited, who took part, and the call buttons. */
export default async function CallDetailPage({ params }: PageProps<"/calls/[id]">) {
  const user = await requireUser();
  const { id } = await params;
  const call = await getCallForUser(user.communityId, id, user.id);
  if (!call) notFound();
  const canLink = call.permissions.manageLink && call.status !== "ended";
  const [t, format, invitees, attendees, lk, invite] = await Promise.all([
    getTranslations("calls"),
    getFormatter(),
    listCallInvitees(call.id),
    listCallAttendees(call.id),
    getLiveKitConfig(),
    canLink ? getMeetingInvite(call.id) : Promise.resolve(undefined),
  ]);
  const available = !!lk?.enabled;
  const minutes = callMinutes(call);
  const canInvite = call.permissions.invite && call.status !== "ended";

  return (
    <article className="mx-auto max-w-5xl">
      <Link href="/calls" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {t("title")}
      </Link>
      <MeetingLayout
        header={
          <header>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <MeetingStatusBadge status={call.status} label={t(`status.${call.status}`)} />
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Lock className="size-3.5" aria-hidden /> {t("private")}
              </span>
            </div>
            <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">{call.title}</h1>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              {call.creator ? (
                <div className="flex items-center gap-3">
                  <UserAvatar user={call.creator} size={40} />
                  <div className="leading-tight">
                    <div className="text-xs text-muted-foreground">{t("detail.creator")}</div>
                    <div className="text-sm font-medium">{call.creator.name}</div>
                  </div>
                </div>
              ) : (
                <span />
              )}
              <CallMenu callId={call.id} title={call.title} permissions={call.permissions} />
            </div>
            {call.access === "admin" && <p className="mt-4 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">{t("detail.adminView")}</p>}
          </header>
        }
        aside={
          <Card>
            <CardContent className="grid gap-4 pt-6">
              <CallPrimaryActions callId={call.id} status={call.status} permissions={call.permissions} available={available} />
              {call.status === "live" && (
                <div className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-300">
                  <Users className="size-4" aria-hidden /> {t("participants", { count: call.participantCount })}
                </div>
              )}
              {call.status === "ended" && call.endedAt && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Clock className="size-4" aria-hidden />
                  {t("endedAt", { date: format.dateTime(call.endedAt, { dateStyle: "medium", timeStyle: "short" }) })}
                  {minutes !== null && ` · ${t("duration", { minutes })}`}
                </div>
              )}
            </CardContent>
          </Card>
        }
      >
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle className="text-base">{t("detail.invitees")}</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              {canLink && <CallLinkButton callId={call.id} invite={{ url: invite?.url ?? null, enabled: invite?.enabled ?? false, useCount: invite?.useCount ?? 0 }} />}
              {canInvite && <InviteToCallDialog callId={call.id} invitedIds={invitees.map((i) => i.userId)} />}
            </div>
          </CardHeader>
          <CardContent>
            {invitees.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("detail.noInvitees")}</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {invitees.map((i) => (
                  <li key={i.userId} className="inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2 text-xs">
                    <UserAvatar user={i} size={18} variant="thumb" />
                    {i.name}
                    {i.source === "link" && <span className="text-muted-foreground">· {t("detail.viaLink")}</span>}
                    {call.permissions.invite && <RemoveInviteeButton callId={call.id} userId={i.userId} name={i.name} />}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        {attendees.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("detail.attendees")}</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-wrap gap-2">
                {attendees.map((a) => (
                  <li key={a.id} className="inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2 text-xs">
                    <UserAvatar user={a} size={18} variant="thumb" />
                    {a.name}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </MeetingLayout>
    </article>
  );
}
