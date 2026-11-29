import { getTranslations } from "next-intl/server";
import { requireAdmin } from "@/server/auth/session";
import { listSpaces } from "@/server/domain/meetings";
import { listCallsForAdmin } from "@/server/domain/calls";
import { PageHeader } from "@/components/common/page-header";
import { CallSection } from "@/components/calls/call-list";
import { SpaceDialog } from "./space-dialog";
import { SpaceList } from "./space-list";

export default async function AdminMeetingSpacesPage() {
  const user = await requireAdmin();
  const [t, tc, spaces, calls] = await Promise.all([getTranslations("admin.meetings"), getTranslations("calls"), listSpaces(user.communityId), listCallsForAdmin(user.communityId, { limit: 50 })]);
  return (
    <div className="max-w-4xl">
      <PageHeader title={t("title")} description={t("intro")} actions={<SpaceDialog mode="create" />} />
      <SpaceList spaces={spaces.map((s) => ({ id: s.id, name: s.name, slug: s.slug, purpose: s.purpose, description: s.description, icon: s.icon, meetingCount: s.meetingCount, liveCount: s.liveCount }))} />

      {/* Private calls (docs/private-calls.md 4): admins see every one of them, members only their own. */}
      <section className="mt-10 grid gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">{tc("admin.title")}</h2>
          <p className="text-sm text-muted-foreground">{tc("admin.intro")}</p>
        </div>
        {calls.length === 0 ? <p className="text-sm text-muted-foreground">{tc("admin.empty")}</p> : <CallSection calls={calls} />}
      </section>
    </div>
  );
}
