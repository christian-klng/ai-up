import { getTranslations } from "next-intl/server";
import { canManagePublicPages, requireAdmin } from "@/server/auth/session";
import { listAreas } from "@/server/domain/knowledge";
import { listOpenFormAreaIds } from "@/server/domain/collection-forms";
import { listAllAssignments, listTemplates } from "@/server/domain/templates";
import { PageHeader } from "@/components/common/page-header";
import { AreaDialog } from "./area-dialog";
import { AreaList } from "./area-list";

export default async function AdminKnowledgePage() {
  const user = await requireAdmin();
  const [t, areas, assignments, templates, canPublish, openForms] = await Promise.all([
    getTranslations("admin.knowledge"),
    listAreas(user.communityId),
    listAllAssignments(user.communityId),
    listTemplates(user.communityId),
    canManagePublicPages(user.communityId),
    listOpenFormAreaIds(user.communityId),
  ]);
  return (
    <div className="max-w-4xl">
      <PageHeader title={t("title")} description={t("intro")} actions={<AreaDialog mode="create" />} />
      <AreaList
        areas={areas.map((a) => ({
          id: a.id,
          name: a.name,
          slug: a.slug,
          purpose: a.purpose,
          description: a.description,
          icon: a.icon,
          layout: a.layout,
          sortMode: a.sortMode,
          votingEnabled: a.votingEnabled,
          contentCount: a.contentCount,
          publicOnSite: a.publicOnSite,
          formOpen: openForms.has(a.id),
          assignedTemplateIds: (assignments.get(a.id) ?? []).map((tpl) => tpl.id),
        }))}
        canPublish={canPublish}
        templates={templates.map((tpl) => ({ id: tpl.id, name: tpl.name, icon: tpl.icon, isSystem: tpl.isSystem }))}
      />
    </div>
  );
}
