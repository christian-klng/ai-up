import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/server/auth/session";
import { getCallForUser, listCallInvitees } from "@/server/domain/calls";
import { LiveKitNotConfiguredError, requireLiveKit } from "@/server/meetings/livekit";
import { MeetingCall } from "@/components/meetings/meeting-call";
import { InviteToCallDialog } from "@/components/calls/call-dialogs";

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
  const invitees = call.permissions.invite ? await listCallInvitees(call.id) : [];
  return (
    <MeetingCall
      meetingId={call.id}
      private
      title={call.title}
      kind="video"
      callHref={`${backHref}/call`}
      backHref={backHref}
      recordingEnabled={false}
      toolbar={call.permissions.invite ? <InviteToCallDialog callId={call.id} invitedIds={invitees.map((i) => i.userId)} variant="secondary" /> : undefined}
    />
  );
}
