import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/server/db/client";
import { contentVotes, contents, users } from "@/server/db/schema";
import { contentEventPayload, getAreaById, getContent } from "@/server/domain/knowledge";
import { emitDomainEvent, type EventOrigin } from "@/server/events/bus";
import { publishToCommunity } from "@/server/realtime/publish";

/**
 * Feature voting: members upvote entries of collections with `voting_enabled`, one vote each.
 * `contents.vote_count` mirrors the rows of `content_votes` and is recounted on every change, so a
 * vote lost to a cascade (deleted account) heals with the next one. A vote is not a version: no
 * history entry, no evaluation, no `updated_at` bump (the "updated" sort would otherwise reshuffle).
 */
export type VoteResult = { ok: true; voted: boolean; count: number } | { ok: false; error: "not_found" | "voting_disabled" };

/**
 * Sets the member's vote on an entry to `voted` (idempotent – a double click cannot vote twice).
 * Emits `content.voted` only for a vote that was actually added.
 */
export async function setContentVote(communityId: string, contentId: string, userId: string, voted: boolean, origin: EventOrigin = { kind: "user" }): Promise<VoteResult> {
  const content = await getContent(communityId, contentId);
  if (!content) return { ok: false, error: "not_found" };
  const area = await getAreaById(communityId, content.areaId);
  if (!area) return { ok: false, error: "not_found" };
  // Withdrawing stays possible after voting was switched off, adding does not.
  if (!area.votingEnabled && voted) return { ok: false, error: "voting_disabled" };

  const { changed, count } = await db.transaction(async (tx) => {
    // Lock the entry first: the recount below then sees every vote committed before ours.
    await tx.select({ id: contents.id }).from(contents).where(eq(contents.id, contentId)).for("update");
    const rows = voted
      ? await tx.insert(contentVotes).values({ contentId, userId }).onConflictDoNothing().returning({ contentId: contentVotes.contentId })
      : await tx
          .delete(contentVotes)
          .where(and(eq(contentVotes.contentId, contentId), eq(contentVotes.userId, userId)))
          .returning({ contentId: contentVotes.contentId });
    const [row] = await tx
      .update(contents)
      .set({
        voteCount: sql`(select count(*)::int from ${contentVotes} v where v.content_id = ${contentId})`,
        // Keep updated_at as it is – $onUpdate would stamp it otherwise.
        updatedAt: sql`${contents.updatedAt}`,
      })
      .where(eq(contents.id, contentId))
      .returning({ voteCount: contents.voteCount });
    return { changed: rows.length > 0, count: row?.voteCount ?? 0 };
  });

  if (changed) {
    await publishToCommunity(communityId, "content.votes.updated", { contentId, count });
    if (voted) {
      const voter = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { id: true, name: true } });
      const v = content.version;
      const base = await contentEventPayload(content, { title: content.title, url: v?.url ?? null, bodyMarkdown: v?.bodyMarkdown ?? null }, v?.versionNo ?? content.versionCount, userId, origin);
      emitDomainEvent("content.voted", communityId, { ...base, votes: count, voter: { id: userId, name: voter?.name ?? "" } });
    }
  }
  return { ok: true, voted, count };
}

/** Which of these entries the member has voted for (one query for a whole collection page). */
export async function votedContentIds(userId: string, contentIds: string[]): Promise<Set<string>> {
  if (!contentIds.length) return new Set();
  const rows = await db
    .select({ contentId: contentVotes.contentId })
    .from(contentVotes)
    .where(and(eq(contentVotes.userId, userId), inArray(contentVotes.contentId, contentIds)));
  return new Set(rows.map((r) => r.contentId));
}
