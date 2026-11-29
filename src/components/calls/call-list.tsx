import Link from "next/link";
import { getFormatter, getTranslations } from "next-intl/server";
import { Phone } from "lucide-react";
import type { CallListItem } from "@/server/domain/calls";
import { UserAvatar } from "@/components/shell/user-avatar";
import { MeetingStatusBadge } from "@/components/meetings/meeting-badges";

/** Whole minutes between start and end of a call, or null when it never started. */
export function callMinutes(call: { startedAt: Date | null; endedAt: Date | null }): number | null {
  if (!call.startedAt || !call.endedAt) return null;
  return Math.max(0, Math.round((call.endedAt.getTime() - call.startedAt.getTime()) / 60_000));
}

/** One section of private calls ("Live now", "Ready", "History"); renders nothing when empty. */
export async function CallSection({ title, calls, extra }: { title?: string; calls: (CallListItem & { inviteeCount?: number })[]; extra?: React.ReactNode }) {
  if (calls.length === 0 && !extra) return null;
  const [t, format] = await Promise.all([getTranslations("calls"), getFormatter()]);
  return (
    <section className="grid gap-2">
      {title && <h2 className="text-sm font-medium uppercase tracking-wider text-muted-foreground">{title}</h2>}
      {calls.length > 0 && (
        <ul className="divide-y rounded-lg border bg-card">
          {calls.map((c) => {
            const minutes = callMinutes(c);
            const relation =
              c.relation === "created" ? t("relation.created") : c.relation === "link" ? t("relation.link") : c.relation === "admin" ? t("relation.admin", { name: c.creator?.name ?? "–" }) : t("relation.direct", { name: c.creator?.name ?? "–" });
            const when = c.status === "ended" && c.endedAt ? t("endedAt", { date: format.dateTime(c.endedAt, { dateStyle: "medium", timeStyle: "short" }) }) : t("createdAt", { date: format.relativeTime(c.createdAt) });
            return (
              <li key={c.id}>
                <Link href={`/calls/${c.id}`} className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-accent/40">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <Phone className="size-4" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{c.title}</span>
                      <MeetingStatusBadge status={c.status} label={t(`status.${c.status}`)} />
                      {c.status === "live" && <span className="text-xs text-muted-foreground">{t("participants", { count: c.participantCount })}</span>}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {relation} · {when}
                      {c.status === "ended" && minutes !== null && ` · ${t("duration", { minutes })}`}
                      {c.inviteeCount !== undefined && ` · ${t("admin.invitees", { count: c.inviteeCount })}`}
                    </span>
                  </span>
                  {c.creator && <UserAvatar user={c.creator} size={24} variant="thumb" />}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {extra}
    </section>
  );
}
