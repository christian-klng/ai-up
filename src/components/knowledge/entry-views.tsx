import Link from "next/link";
import { Pin, Send } from "lucide-react";
import { AreaIcon } from "@/components/knowledge/area-icon";
import { FileIcon } from "@/components/knowledge/file-icon";
import { Markdown } from "@/components/content/markdown";
import { VoteButton } from "@/components/knowledge/vote-button";
import { UserAvatar } from "@/components/shell/user-avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FileFormat } from "@/lib/file-formats";

/**
 * Presentational entry renderings for the collection layouts (grid, compact,
 * list, blog, folder). Server components; labels come in as props so the page owns i18n.
 */
export type EntryViewItem = {
  href: string;
  title: string;
  /** cropped preview (thumb variant / link preview / video still) */
  thumbSrc?: string;
  /** uncropped image for the blog layout */
  fullImageSrc?: string;
  excerpt?: string;
  bodyMarkdown?: string;
  author: { id: string; name: string; avatarMediaId: string | null } | null;
  /** set for entries sent in through the collection's public form: the label shown instead of an author */
  externalLabel?: string;
  dateLabel: string;
  pinned: boolean;
  /** set in collections with voting switched on (the folder layout shows no votes) */
  vote?: { contentId: string; count: number; voted: boolean };
};

/** Characters of teaser markdown above which the blog layout clamps and offers "read more". */
const BLOG_CLAMP_CHARS = 600;

/** Blog teaser source: the entry markdown without mermaid fences (process elements emit raw mermaid). */
export function blogTeaser(bodyMarkdown: string | null | undefined): { markdown: string; clamped: boolean } {
  const markdown = (bodyMarkdown ?? "").replace(/```mermaid[\s\S]*?```/g, "").trim();
  return { markdown, clamped: markdown.length > BLOG_CLAMP_CHARS };
}

function PinnedBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs text-primary">
      <Pin className="size-3" /> {label}
    </span>
  );
}

/** Marks an entry that came from outside the community (docs/externe-formulare.md). */
export function ExternalBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-800 dark:text-emerald-300">
      <Send className="size-3" /> {label}
    </span>
  );
}

function MetaRow({ item, className }: { item: EntryViewItem; className?: string }) {
  return (
    <span className={cn("flex items-center gap-2 text-xs text-muted-foreground", className)}>
      {item.author && <UserAvatar user={item.author} size={20} variant="thumb" />}
      {item.externalLabel ? <ExternalBadge label={item.externalLabel} /> : <span className="truncate">{item.author?.name}</span>}
      <span className="ml-auto shrink-0">{item.dateLabel}</span>
      {item.vote && <VoteButton contentId={item.vote.contentId} count={item.vote.count} voted={item.vote.voted} />}
    </span>
  );
}

/**
 * The whole card opens the entry through the title link stretched over it (`after:inset-0`), so
 * the vote button can sit inside the card without nesting a button in a link.
 */
export function EntryCard({ item, variant, showImageSlot, areaIcon, pinnedLabel }: { item: EntryViewItem; variant: "grid" | "compact"; showImageSlot: boolean; areaIcon: string; pinnedLabel: string }) {
  return (
    <div className="group relative flex h-full flex-col overflow-hidden rounded-lg border bg-card transition-colors hover:bg-accent/40 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-ring">
      {showImageSlot && (
        <span className="block aspect-[16/9] w-full overflow-hidden bg-muted">
          {item.thumbSrc ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={item.thumbSrc} alt="" className="size-full object-cover" loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            <span className="flex size-full items-center justify-center">
              <AreaIcon icon={areaIcon} className="size-8 opacity-20" />
            </span>
          )}
        </span>
      )}
      <span className={cn("flex flex-1 flex-col", variant === "compact" ? "gap-1.5 p-3" : "gap-2 p-4")}>
        {item.pinned && <PinnedBadge label={pinnedLabel} />}
        <Link href={item.href} className={cn("line-clamp-2 font-medium after:absolute after:inset-0 focus-visible:outline-none group-hover:underline", variant === "compact" && "text-sm")}>
          {item.title}
        </Link>
        {variant === "grid" && item.excerpt && <span className={cn("text-sm text-muted-foreground", showImageSlot ? "line-clamp-2" : "line-clamp-3")}>{item.excerpt}</span>}
        <MetaRow item={item} className="mt-auto pt-2" />
      </span>
    </div>
  );
}

export function EntryListItem({ item }: { item: EntryViewItem }) {
  const link = (
    <Link href={item.href} className="group flex min-w-0 flex-1 items-center gap-3 px-4 py-3 transition-colors hover:bg-accent/40">
      {item.thumbSrc && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.thumbSrc} alt="" className="size-12 shrink-0 rounded-md border bg-muted object-cover" loading="lazy" referrerPolicy="no-referrer" />
      )}
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="line-clamp-1 font-medium group-hover:underline">{item.title}</span>
          {item.pinned && <Pin className="size-3 shrink-0 text-primary" />}
        </span>
        {item.excerpt && <span className="line-clamp-1 text-sm text-muted-foreground">{item.excerpt}</span>}
      </span>
      <span className="hidden shrink-0 items-center gap-2 text-xs text-muted-foreground sm:flex">
        {item.author && <UserAvatar user={item.author} size={20} variant="thumb" />}
        <span>{item.dateLabel}</span>
      </span>
    </Link>
  );
  if (!item.vote) return link;
  // Feature voting: the vote tile left of the entry, like a classic idea board.
  return (
    <div className="flex items-center">
      <VoteButton contentId={item.vote.contentId} count={item.vote.count} voted={item.vote.voted} variant="box" className="ml-4" />
      {link}
    </div>
  );
}

export function EntryBlogPost({ item, pinnedLabel, readMoreLabel }: { item: EntryViewItem; pinnedLabel: string; readMoreLabel: string }) {
  const teaser = blogTeaser(item.bodyMarkdown);
  return (
    <article className="grid gap-3">
      {item.pinned && (
        <span>
          <PinnedBadge label={pinnedLabel} />
        </span>
      )}
      <h2 className="text-xl font-semibold tracking-tight text-balance">
        <Link href={item.href} className="hover:underline">
          {item.title}
        </Link>
      </h2>
      <MetaRow item={item} />
      {item.fullImageSrc && (
        <Link href={item.href} className="block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={item.fullImageSrc} alt="" className="h-auto w-full rounded-md border bg-muted" loading="lazy" referrerPolicy="no-referrer" />
        </Link>
      )}
      {teaser.markdown && (
        <div className={cn(teaser.clamped && "relative max-h-80 overflow-hidden")}>
          <Markdown className="prose-sm">{teaser.markdown}</Markdown>
          {teaser.clamped && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-background" aria-hidden />}
        </div>
      )}
      {teaser.clamped && (
        <div>
          <Button asChild variant="outline" size="sm">
            <Link href={item.href}>{readMoreLabel}</Link>
          </Button>
        </div>
      )}
    </article>
  );
}

/**
 * Desktop-style tile for the "folder" layout: file icon, centred label, one
 * click opens the entry. The label clamps to two lines and unfolds on hover,
 * the way a selected desktop icon shows its full name; format, author and date
 * ride along in the tooltip.
 */
export function EntryFolderItem({ item, format, icon, formatName, pinnedLabel }: { item: EntryViewItem; format: FileFormat; icon: string; formatName?: string; pinnedLabel: string }) {
  const tooltip = [item.title, formatName, item.externalLabel ?? item.author?.name, item.dateLabel].filter(Boolean).join(" · ");
  return (
    <Link
      href={item.href}
      title={tooltip}
      className="group flex flex-col items-center gap-1.5 rounded-lg px-2 py-3 text-center transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="relative block">
        <FileIcon format={format} icon={icon} />
        {item.pinned && (
          <span className="absolute -right-1 bottom-0 flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm" title={pinnedLabel}>
            <Pin className="size-3" />
          </span>
        )}
      </span>
      <span className="line-clamp-2 text-xs leading-snug break-words group-hover:line-clamp-none group-focus-visible:line-clamp-none">{item.title}</span>
    </Link>
  );
}
