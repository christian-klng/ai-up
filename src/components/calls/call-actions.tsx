"use client";

import Link from "next/link";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { EyeOff, LogIn, MoreHorizontal, Pencil, Play, RotateCcw, Square, Trash2, X } from "lucide-react";
import { deleteCallAction, endCallAction, hideCallAction, removeCallInviteeAction, reopenCallAction } from "@/server/actions/calls";
import type { CallPermissions } from "@/lib/calls";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { RenameCallDialog, useCallErrorText } from "./call-dialogs";

/** Join / end / start again – the buttons of the call's details card. */
export function CallPrimaryActions({ callId, status, permissions, available }: { callId: string; status: "scheduled" | "live" | "ended"; permissions: CallPermissions; available: boolean }) {
  const t = useTranslations("calls");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <div className="grid gap-2">
      {status !== "ended" && available && permissions.join && (
        <Button asChild size="lg" className="w-full">
          <Link href={`/calls/${callId}/call`}>
            {status === "live" ? <LogIn className="size-4" /> : <Play className="size-4" />} {status === "live" ? t("actions.join") : t("actions.enter")}
          </Link>
        </Button>
      )}
      {status === "live" && permissions.end && (
        <Button
          variant="outline"
          className="w-full"
          disabled={pending}
          onClick={() => {
            if (!confirm(t("actions.confirmEnd"))) return;
            start(async () => {
              const res = await endCallAction(callId);
              if (res.ok) toast.success(t("actions.ended"));
              else toast.error(errorText(res.code));
              router.refresh();
            });
          }}
        >
          <Square className="size-4" /> {t("actions.end")}
        </Button>
      )}
      {status === "ended" && permissions.reopen && available && (
        <Button
          variant="outline"
          className="w-full"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const res = await reopenCallAction(callId);
              if (!res.ok) toast.error(errorText(res.code));
              router.refresh();
            })
          }
        >
          <RotateCcw className="size-4" /> {t("actions.reopen")}
        </Button>
      )}
      {!available ? <p className="text-xs text-muted-foreground">{t("unavailable")}</p> : status === "scheduled" ? <p className="text-xs text-muted-foreground">{t("hints.ready")}</p> : status === "ended" ? <p className="text-xs text-muted-foreground">{t("hints.ended")}</p> : null}
    </div>
  );
}

/** Rename / delete for the creator, "remove from my history" for invitees. */
export function CallMenu({ callId, title, permissions }: { callId: string; title: string; permissions: CallPermissions }) {
  const t = useTranslations("calls");
  const tc = useTranslations("common");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [pending, start] = useTransition();
  if (!permissions.rename && !permissions.delete && !permissions.hide) return null;
  return (
    <div className="flex items-center gap-1">
      {permissions.rename && (
        <RenameCallDialog
          callId={callId}
          title={title}
          trigger={
            <Button variant="outline" size="sm">
              <Pencil className="size-4" /> {t("actions.rename")}
            </Button>
          }
        />
      )}
      {(permissions.delete || permissions.hide) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={tc("actions")} disabled={pending}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {permissions.hide && (
              <DropdownMenuItem
                onSelect={() =>
                  start(async () => {
                    const res = await hideCallAction(callId);
                    if (!res.ok) return void toast.error(errorText(res.code));
                    toast.success(t("actions.hidden"));
                    router.push("/calls");
                    router.refresh();
                  })
                }
              >
                <EyeOff className="size-4" /> {t("actions.hide")}
              </DropdownMenuItem>
            )}
            {permissions.delete && (
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => {
                  if (!confirm(t("actions.confirmDelete"))) return;
                  start(async () => {
                    const res = await deleteCallAction(callId);
                    if (!res.ok) return void toast.error(errorText(res.code));
                    toast.success(t("actions.deleted"));
                    router.push("/calls");
                    router.refresh();
                  });
                }}
              >
                <Trash2 className="size-4" /> {t("actions.delete")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

export function RemoveInviteeButton({ callId, userId, name }: { callId: string; userId: string; name: string }) {
  const t = useTranslations("calls.detail");
  const errorText = useCallErrorText();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
      aria-label={t("removeInvitee", { name })}
      title={t("removeInvitee", { name })}
      onClick={() => {
        if (!confirm(t("confirmRemove", { name }))) return;
        start(async () => {
          const res = await removeCallInviteeAction({ callId, userId });
          if (!res.ok) toast.error(errorText(res.code));
          router.refresh();
        });
      }}
    >
      <X className="size-3" />
    </button>
  );
}
