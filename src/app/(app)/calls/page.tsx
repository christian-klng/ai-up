import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { requireUser } from "@/server/auth/session";
import { listCallsForUser } from "@/server/domain/calls";
import { getLiveKitConfig } from "@/server/domain/integrations";
import { PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { StartCallDialog } from "@/components/calls/call-dialogs";
import { CallSection } from "@/components/calls/call-list";

const HISTORY_PAGE = 20;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("calls");
  return { title: t("title") };
}

/** "My calls": the private calls someone started or was invited to (docs/private-calls.md 5.4/5.5). */
export default async function CallsPage({ searchParams }: PageProps<"/calls">) {
  const user = await requireUser();
  const sp = await searchParams;
  const page = Math.max(0, Number.parseInt(typeof sp.page === "string" ? sp.page : "0", 10) || 0);
  const [t, live, ready, history, lk] = await Promise.all([
    getTranslations("calls"),
    listCallsForUser(user.communityId, user.id, { section: "live" }),
    listCallsForUser(user.communityId, user.id, { section: "ready" }),
    // one more than shown tells whether there is an older page
    listCallsForUser(user.communityId, user.id, { section: "history", limit: HISTORY_PAGE + 1, offset: page * HISTORY_PAGE }),
    getLiveKitConfig(),
  ]);
  const hasOlder = history.length > HISTORY_PAGE;
  const nothing = live.length + ready.length + history.length === 0 && page === 0;

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={t("title")} description={t("intro")} actions={<StartCallDialog available={!!lk?.enabled} />} />
      {nothing ? (
        <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">{t("empty")}</div>
      ) : (
        <div className="grid gap-6">
          <CallSection title={t("sections.live")} calls={live} />
          <CallSection title={t("sections.ready")} calls={ready} />
          <CallSection
            title={t("sections.history")}
            calls={history.slice(0, HISTORY_PAGE)}
            extra={
              history.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("emptyHistory")}</p>
              ) : (
                (page > 0 || hasOlder) && (
                  <div className="flex justify-between">
                    {page > 0 ? (
                      <Button asChild variant="ghost" size="sm">
                        <Link href={page === 1 ? "/calls" : `/calls?page=${page - 1}`}>{t("newer")}</Link>
                      </Button>
                    ) : (
                      <span />
                    )}
                    {hasOlder && (
                      <Button asChild variant="ghost" size="sm">
                        <Link href={`/calls?page=${page + 1}`}>{t("older")}</Link>
                      </Button>
                    )}
                  </div>
                )
              )
            }
          />
        </div>
      )}
    </div>
  );
}
