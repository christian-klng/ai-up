import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";
import { LinkIcon, Lock } from "lucide-react";
import { getAccount, getPublicCommunity } from "@/server/auth/session";
import { getMembership } from "@/server/domain/communities";
import { resolveInvite, type ResolvedInvite } from "@/server/domain/invites";
import { countSpaces } from "@/server/domain/meetings";
import { getMedia } from "@/server/media/storage";
import { env } from "@/server/env";
import { markdownToPlainText } from "@/lib/meetings";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { MeetingCover, MeetingFacts, MeetingHeader, MeetingLayout } from "@/components/meetings/meeting-detail";
import { MeetingStatusBadge } from "@/components/meetings/meeting-badges";
import { UserAvatar } from "@/components/shell/user-avatar";
import { InviteForm } from "./invite-form";
import { MeetingJoinButton } from "./meeting-join-button";
import { isLiveTranscriptionAvailable } from "@/server/meetings/listener";

/** Date line for the OpenGraph description. */
async function startsAtLabel(resolved: ResolvedInvite): Promise<string | null> {
  if (!resolved.meeting.startsAt) return null;
  const format = await getFormatter();
  return format.dateTime(resolved.meeting.startsAt, { dateStyle: "long", timeStyle: "short" });
}

/**
 * The invite link is the only public meeting URL, so this is where social previews come from:
 * title, description with date and space, and the cover image (ideally 1200×630).
 */
export async function generateMetadata({ params }: PageProps<"/invite/[token]">): Promise<Metadata> {
  const { token } = await params;
  const [resolved, settings] = await Promise.all([resolveInvite(token), getPublicCommunity()]);
  if (!resolved) return { title: settings.name, robots: { index: false } };
  if (resolved.kind === "call") {
    // A private call: the title only – no description, no image, nothing about who else is in it.
    return { title: { absolute: `${resolved.meeting.title} · ${settings.name}` }, robots: { index: false }, openGraph: { type: "website", siteName: settings.name, title: resolved.meeting.title } };
  }
  const when = await startsAtLabel(resolved);
  const description = [when, resolved.space?.name, resolved.meeting.description && markdownToPlainText(resolved.meeting.description)].filter(Boolean).join(" · ").slice(0, 300);
  const cover = resolved.meeting.coverMediaId ? await getMedia(resolved.meeting.coverMediaId) : undefined;
  const images = cover ? [{ url: `${env.APP_URL}/api/files/${cover.id}`, width: cover.width ?? undefined, height: cover.height ?? undefined, alt: resolved.meeting.title }] : undefined;
  return {
    title: { absolute: `${resolved.meeting.title} · ${settings.name}` },
    description,
    robots: { index: false },
    openGraph: { type: "website", siteName: settings.name, title: resolved.meeting.title, description, url: `${env.APP_URL}/invite/${token}`, images },
    twitter: { card: images ? "summary_large_image" : "summary", title: resolved.meeting.title, description, images: images?.map((i) => i.url) },
  };
}

/**
 * Public landing page of a meeting invite link – the meeting page without members-only parts
 * (participants, recording, protocol). Signed-in members go straight to the meeting; everyone else
 * registers in the details card (and is activated right away) or signs in with the meeting as target.
 */
export default async function InvitePage({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const [resolved, account, t] = await Promise.all([resolveInvite(token), getAccount(), getTranslations("auth.invite")]);

  if (!resolved) {
    return (
      <Card className="mx-auto max-w-md">
        <CardHeader>
          <LinkIcon className="size-8 text-muted-foreground" aria-hidden />
          <CardTitle>{t("invalidTitle")}</CardTitle>
          <CardDescription>{t("invalidBody")}</CardDescription>
        </CardHeader>
        <CardContent>
          <Link href="/login" className="text-sm font-medium underline-offset-4 hover:underline">
            {t("toLogin")}
          </Link>
        </CardContent>
      </Card>
    );
  }

  // Signed in: a member of *this* community goes through /open (which also points the active
  // community at it); anyone else is offered the join, because the link invites into the community
  // just as much as into the meeting.
  if (account && account.status === "active") {
    const membership = await getMembership(resolved.communityId, account.id);
    if (membership?.status === "active") redirect(`/invite/${token}/open`);
  } else if (account) {
    redirect("/pending");
  }

  const settings = await getPublicCommunity();
  const { meeting, host, space } = resolved;
  const t2 = await getTranslations("calls.inviteLink");
  const loginHref = `/login?next=${encodeURIComponent(resolved.landingHref)}`;
  const join = account ? <MeetingJoinButton token={token} label={resolved.kind === "call" ? t2("joinAndOpen") : undefined} /> : <InviteForm token={token} loginHref={loginHref} variant={resolved.kind} />;

  if (resolved.kind === "call") {
    const tc = await getTranslations("calls");
    return (
      <article className="mx-auto max-w-xl">
        <header className="mb-6">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <MeetingStatusBadge status={meeting.status} label={tc(`status.${meeting.status}`)} />
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="size-3.5" aria-hidden /> {t2("private")}
            </span>
          </div>
          <h1 className="text-3xl font-semibold tracking-tight text-balance">{meeting.title}</h1>
          {host && (
            <div className="mt-4 flex items-center gap-3">
              <UserAvatar user={host} size={40} />
              <div className="leading-tight">
                <div className="text-xs text-muted-foreground">{t2("invitedBy")}</div>
                <div className="text-sm font-medium">{host.name}</div>
              </div>
            </div>
          )}
        </header>
        <Card>
          <CardHeader>
            <CardTitle>{t("title", { app: settings.name })}</CardTitle>
            <CardDescription>{t2("intro")}</CardDescription>
          </CardHeader>
          <CardContent>{join}</CardContent>
        </Card>
      </article>
    );
  }
  return (
    <article>
      <MeetingCover mediaId={meeting.coverMediaId} className="mb-6" />
      <MeetingLayout
        header={<MeetingHeader status={meeting.status} startsAt={meeting.startsAt} kind={meeting.kind} title={meeting.title} host={host} description={meeting.description} />}
        aside={
          <Card>
            <CardHeader>
              <CardTitle>{t("title", { app: settings.name })}</CardTitle>
              <CardDescription>{t("intro")}</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4">
              <MeetingFacts startsAt={meeting.startsAt} kind={meeting.kind} recordingEnabled={meeting.recordingEnabled} liveTranscription={await isLiveTranscriptionAvailable(resolved.communityId)} status={meeting.status} space={space && (await countSpaces(resolved.communityId)) > 1 ? space : undefined} />
              <Separator />
              {join}
            </CardContent>
          </Card>
        }
      />
    </article>
  );
}
