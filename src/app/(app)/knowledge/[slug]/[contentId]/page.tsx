import Link from "next/link";
import { notFound } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";
import { ArrowLeft, Globe, History, Pencil } from "lucide-react";
import { requireUser } from "@/server/auth/session";
import { canEditContent, getAreaBySlug, getContent } from "@/server/domain/knowledge";
import { getEvaluationSummary } from "@/server/domain/evaluation";
import { findPostsPageSlug } from "@/server/domain/posts";
import { getSubmissionForContent } from "@/server/domain/collection-forms";
import { whiteboardAuthorNames } from "@/server/whiteboards/access";
import { votedContentIds } from "@/server/domain/votes";
import { env } from "@/server/env";
import { ContentBody } from "@/components/content/content-body";
import { ImageLightbox } from "@/components/content/image-lightbox";
import { StructuredContentView } from "@/components/structures/structured-content-view";
import { EvaluationPopover } from "@/components/knowledge/evaluation-popover";
import { ExternalBadge } from "@/components/knowledge/entry-views";
import { VoteButton } from "@/components/knowledge/vote-button";
import { UserAvatar } from "@/components/shell/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ContentActions } from "./content-actions";
import { PublishControl } from "./publish-control";

export default async function ContentPage({ params }: PageProps<"/knowledge/[slug]/[contentId]">) {
  const user = await requireUser();
  const { slug, contentId } = await params;
  const [area, content] = await Promise.all([getAreaBySlug(user.communityId, slug), getContent(user.communityId, contentId)]);
  if (!area || !content || content.areaId !== area.id) notFound();
  const [t, format] = await Promise.all([getTranslations("knowledge"), getFormatter()]);
  const v = content.version;
  const editable = canEditContent(user, content);
  const evaluation = await getEvaluationSummary(user.communityId, content.id, content.currentVersionId, v?.meta.structure?.structureId ?? null);
  // Public collections: where a published entry can be read without an account.
  const postsPage = area.publicOnSite && content.publishedAt ? await findPostsPageSlug(user.communityId, area.id) : null;
  const publicHref = postsPage && content.slug ? `/${postsPage}/${content.slug}` : null;
  // Sent in through the public form: who it came from is for admins only (docs/externe-formulare.md 2).
  const showVote = area.votingEnabled;
  const hasVoted = showVote ? (await votedContentIds(user.id, [content.id])).has(content.id) : false;
  const submission = content.external && user.role === "admin" ? await getSubmissionForContent(user.communityId, content.id) : undefined;

  return (
    <article className="mx-auto max-w-3xl">
      <Link href={`/knowledge/${area.slug}`} className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {area.name}
      </Link>

      <header className="mb-6 grid gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            {showVote && <VoteButton contentId={content.id} count={content.voteCount} voted={hasVoted} variant="box" />}
            <h1 className="text-2xl font-semibold tracking-tight text-balance">{content.title}</h1>
          </div>
          <div className="flex items-center gap-1">
            <Button asChild variant="ghost" size="sm">
              <Link href={`/knowledge/${area.slug}/${content.id}/history`}>
                <History className="size-4" /> {t("view.history")}
              </Link>
            </Button>
            {editable && (
              <Button asChild variant="outline" size="sm">
                <Link href={`/knowledge/${area.slug}/${content.id}/edit`}>
                  <Pencil className="size-4" /> {t("view.edit")}
                </Link>
              </Button>
            )}
            {area.publicOnSite && user.role === "admin" && <PublishControl contentId={content.id} published={Boolean(content.publishedAt)} />}
            {evaluation && (
              <EvaluationPopover
                contentId={content.id}
                rows={evaluation.rows.map((r) => ({ key: r.criterionKey, title: r.criterionTitle, status: r.status, reason: r.reason, checkedAt: r.createdAt.toISOString() }))}
                pending={evaluation.pending}
                criteriaCount={evaluation.criteriaCount}
                canRecheck={editable}
              />
            )}
            <ContentActions contentId={content.id} areaSlug={area.slug} pinned={content.pinned} canEdit={editable} isAdmin={user.role === "admin"} markdown={v?.bodyMarkdown ?? null} title={content.title} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <Badge variant="secondary">{t(`types.${content.type}`)}</Badge>
          {area.publicOnSite && content.publishedAt && (
            <Badge variant="outline" className="gap-1 border-amber-500/50 text-amber-800 dark:text-amber-300">
              <Globe className="size-3" />
              {publicHref ? (
                <Link href={publicHref} target="_blank" className="hover:underline">
                  {t("publish.publicSince", { date: format.dateTime(content.publishedAt, { dateStyle: "medium" }) })}
                </Link>
              ) : (
                t("publish.publicNoPage", { date: format.dateTime(content.publishedAt, { dateStyle: "medium" }) })
              )}
            </Badge>
          )}
          {content.author && (
            <span className="inline-flex items-center gap-1.5">
              <UserAvatar user={content.author} size={20} variant="thumb" />
              {t("view.createdBy", { name: content.author.name, date: format.dateTime(content.createdAt, { dateStyle: "medium" }) })}
            </span>
          )}
          {content.external && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <ExternalBadge label={t("view.external")} />
              {t("view.externalAt", { date: format.dateTime(content.createdAt, { dateStyle: "medium" }) })}
            </span>
          )}
          {content.versionCount > 1 && (
            <span>
              · {t("view.versions", { count: content.versionCount })} · {t("view.lastEdited", { date: format.dateTime(content.updatedAt, { dateStyle: "medium", timeStyle: "short" }) })}
            </span>
          )}
        </div>
        {submission && (
          <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">
            <span className="text-muted-foreground">{t("view.externalFrom")}</span>{" "}
            {submission.contactName || submission.contactEmail ? (
              <>
                {submission.contactName}
                {submission.contactEmail && (
                  <>
                    {submission.contactName ? " · " : ""}
                    <a href={`mailto:${submission.contactEmail}`} className="underline underline-offset-2">
                      {submission.contactEmail}
                    </a>
                  </>
                )}
              </>
            ) : (
              <span className="text-muted-foreground">{t("view.externalNoContact")}</span>
            )}
            {submission.pageUrl && <span className="text-muted-foreground"> · {t("view.externalPage", { url: submission.pageUrl })}</span>}
          </p>
        )}
      </header>

      {content.type === "structured" && content.media?.kind === "image" && (
        <div className="mb-6">
          <ImageLightbox src={`/api/files/${content.media.id}`} alt={content.title} enlargeLabel={t("view.enlargeImage")} />
        </div>
      )}

      {v && content.type === "structured" && v.meta.structure ? (
        <StructuredContentView meta={v.meta.structure} live={{ contentId: content.id, canEditEntry: editable, authors: await whiteboardAuthorNames(v.meta.structure.answers), maxUploadMb: env.MAX_UPLOAD_MB }} />
      ) : (
        v && (
          <ContentBody
            type={content.type}
            title={content.title}
            bodyMarkdown={v.bodyMarkdown}
            url={v.url}
            media={content.media}
            meta={v.meta}
            labels={{ openLink: t("view.openLink"), downloadVideo: t("view.downloadVideo"), videoUnsupported: t("view.videoUnsupported") }}
          />
        )
      )}
    </article>
  );
}
