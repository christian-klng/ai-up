"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Link2, Loader2, Phone, UserPlus } from "lucide-react";
import { createCallAction, inviteToCallAction, renameCallAction, type CallActionError, type CallMemberOption } from "@/server/actions/calls";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CALL_TITLE_MAX, MAX_CALL_INVITEES } from "@/lib/calls";
import { MemberPicker } from "./member-picker";
import { InviteLinkDialog, type InviteLinkState } from "@/components/meetings/invite-link-dialog";

/** Error message for a failed call action. */
export function useCallErrorText() {
  const t = useTranslations("calls.errors");
  return (code: CallActionError) => (code === "tooManyInvitees" ? t("tooManyInvitees", { max: MAX_CALL_INVITEES }) : t(code));
}

/** "Start a call": optional title, members to invite – then straight into the call. */
export function StartCallDialog({ available, size }: { available: boolean; size?: "default" | "sm" }) {
  const t = useTranslations("calls");
  const tc = useTranslations("common");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [invitees, setInvitees] = useState<CallMemberOption[]>([]);
  const [pending, start] = useTransition();

  if (!available) {
    return (
      <Button size={size} disabled title={t("unavailable")}>
        <Phone className="size-4" /> {t("start")}
      </Button>
    );
  }

  const submit = () =>
    start(async () => {
      const res = await createCallAction({ title: title.trim() || undefined, inviteeIds: invitees.map((m) => m.id) });
      if (!res.ok) {
        toast.error(errorText(res.code));
        return;
      }
      setOpen(false);
      setTitle("");
      setInvitees([]);
      router.push(`/calls/${res.callId}/call`);
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size={size}>
          <Phone className="size-4" /> {t("start")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("dialog.title")}</DialogTitle>
          <DialogDescription>{t("dialog.description")}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="call-title">{t("dialog.titleLabel")}</Label>
            <Input id="call-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={CALL_TITLE_MAX} placeholder={t("dialog.titlePlaceholder")} />
          </div>
          <div className="grid gap-1.5">
            <Label>{t("dialog.inviteLabel")}</Label>
            <MemberPicker value={invitees} onChange={setInvitees} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
            {tc("cancel")}
          </Button>
          <Button onClick={submit} disabled={pending}>
            {pending ? <Loader2 className="size-4 animate-spin" /> : <Phone className="size-4" />} {pending ? t("dialog.submitting") : t("dialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Invite more members into an existing call (host only). Works on the details page and inside the call. */
export function InviteToCallDialog({ callId, invitedIds, variant = "outline", size = "sm" }: { callId: string; invitedIds: string[]; variant?: "outline" | "secondary"; size?: "sm" | "default" }) {
  const t = useTranslations("calls");
  const tc = useTranslations("common");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<CallMemberOption[]>([]);
  const [pending, start] = useTransition();

  const submit = () =>
    start(async () => {
      const res = await inviteToCallAction({ callId, userIds: picked.map((m) => m.id) });
      if (!res.ok) {
        toast.error(errorText(res.code));
        return;
      }
      toast.success(t("invite.done", { count: res.invited }));
      setOpen(false);
      setPicked([]);
      router.refresh();
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant={variant} size={size}>
          <UserPlus className="size-4" /> {t("invite.button")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("invite.title")}</DialogTitle>
          <DialogDescription>{t("invite.description")}</DialogDescription>
        </DialogHeader>
        <MemberPicker value={picked} onChange={setPicked} excludeIds={invitedIds} room={Math.max(0, MAX_CALL_INVITEES - invitedIds.length)} />
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
            {tc("cancel")}
          </Button>
          <Button onClick={submit} disabled={pending || picked.length === 0}>
            {pending && <Loader2 className="size-4 animate-spin" />} {t("invite.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RenameCallDialog({ callId, title, trigger }: { callId: string; title: string; trigger: React.ReactNode }) {
  const t = useTranslations("calls");
  const tc = useTranslations("common");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(title);
  const [pending, start] = useTransition();
  const submit = () =>
    start(async () => {
      const res = await renameCallAction({ callId, title: value });
      if (!res.ok) {
        toast.error(errorText(res.code));
        return;
      }
      setOpen(false);
      router.refresh();
    });
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (o) setValue(title); }}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("actions.renameTitle")}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="grid gap-4">
          <Input value={value} onChange={(e) => setValue(e.target.value)} maxLength={CALL_TITLE_MAX} autoFocus aria-label={t("actions.renameTitle")} />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
              {tc("cancel")}
            </Button>
            <Button type="submit" disabled={pending || !value.trim()}>
              {tc("save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Button + dialog for a private call's public invite link (creator who is an admin only). */
export function CallLinkButton({ callId, invite, variant = "outline", size = "sm" }: { callId: string; invite: InviteLinkState; variant?: "outline" | "secondary"; size?: "sm" | "default" }) {
  const t = useTranslations("calls.linkDialog");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} size={size} onClick={() => setOpen(true)}>
        <Link2 className="size-4" /> {t("button")}
      </Button>
      <InviteLinkDialog meetingId={callId} invite={invite} open={open} onOpenChange={setOpen} call autoEnable />
    </>
  );
}
