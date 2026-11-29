import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/server/auth/session";
import { getCallForUser, listCallInvitees } from "@/server/domain/calls";
import { LiveKitNotConfiguredError, requireLiveKit } from "@/server/meetings/livekit";
import { MeetingCall } from "@/components/meetings/meeting-call";
import { CallLinkButton, InviteToCallDialog } from "@/components/calls/call-dialogs";
import { getMeetingInvite } from "@/server/domain/invites";

/** Full-page view of a private call; the token comes from joinCallAction (CallProvider). */
export default async function CallRoomPage({ params }: PageProps<"/calls/[id]/call">) {
  const user = await requireUser();
  const { id } = await params;
  const call = await getCallForUser(user.communityId, id, user.id);
  if (!call) notFound();
  const backHref = `/calls/${call.id}`;
  if (call.status === "ended") redirect(backHref);
  try {
    await requireLiveKit();
  } catch (err) {
    if (err instanceof LiveKitNotConfiguredError) redirect(backHref);
    throw err;
  }
  const [invitees, invite] = await Promise.all([call.permissions.invite ? listCallInvitees(call.id) : Promise.resolve([]), call.permissions.manageLink ? getMeetingInvite(call.id) : Promise.resolve(undefined)]);
  const toolbar =
    call.permissions.invite || call.permissions.manageLink ? (
      <div className="flex items-center gap-2">
        {call.permissions.manageLink && <CallLinkButton callId={call.id} invite={{ url: invite?.url ?? null, enabled: invite?.enabled ?? false, useCount: invite?.useCount ?? 0 }} variant="secondary" />}
        {call.permissions.invite && <InviteToCallDialog callId={call.id} invitedIds={invitees.map((i) => i.userId)} variant="secondary" />}
      </div>
    ) : undefined;
  return (
    <MeetingCall
      meetingId={call.id}
      private
      title={call.title}
      kind="video"
      callHref={`${backHref}/call`}
      backHref={backHref}
      recordingEnabled={false}
      toolbar={toolbar}
    />
  );
}
