"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ChevronUp } from "lucide-react";
import { setVoteAction } from "@/server/actions/content";
import { useRealtimeEvent } from "@/components/realtime/realtime-provider";
import { cn } from "@/lib/utils";

/**
 * Upvote toggle for entries of collections with voting switched on (src/server/domain/votes.ts).
 * Optimistic: the number moves on click and the server's count replaces it; other members' votes
 * arrive over realtime. "box" is the tall Canny-style tile (list layout, entry page), "pill" sits
 * in a meta row (cards, blog).
 */
export function VoteButton({ contentId, count: initialCount, voted: initialVoted, variant = "pill", className }: { contentId: string; count: number; voted: boolean; variant?: "box" | "pill"; className?: string }) {
  const t = useTranslations("knowledge.voting");
  const [count, setCount] = useState(initialCount);
  const [voted, setVoted] = useState(initialVoted);
  const [pending, start] = useTransition();

  useRealtimeEvent("content.votes.updated", (payload) => {
    if (payload.contentId === contentId) setCount(payload.count);
  });

  const toggle = (e: React.MouseEvent) => {
    // Cards are links around the button – the click must not open the entry.
    e.preventDefault();
    e.stopPropagation();
    if (pending) return;
    const prev = { voted, count };
    const next = !voted;
    setVoted(next);
    setCount(Math.max(0, count + (next ? 1 : -1)));
    start(async () => {
      const res = await setVoteAction(contentId, next).catch(() => null);
      if (res?.ok) {
        setVoted(res.voted);
        setCount(res.count);
        return;
      }
      setVoted(prev.voted);
      setCount(prev.count);
      toast.error(t(res?.ok === false ? `errors.${res.error}` : "errors.unexpected"));
    });
  };

  const label = voted ? t("withdraw") : t("upvote");
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={voted}
      aria-label={`${label} (${t("count", { count })})`}
      title={label}
      className={cn(
        "relative z-10 inline-flex shrink-0 items-center justify-center border font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        variant === "box" ? "min-w-12 flex-col rounded-lg px-2 py-1.5 text-sm" : "gap-0.5 rounded-full py-0.5 pr-2 pl-1 text-xs",
        voted ? "border-primary bg-primary/10 text-primary hover:bg-primary/15" : "bg-background text-muted-foreground hover:border-primary/50 hover:text-foreground",
        className,
      )}
    >
      <ChevronUp className={variant === "box" ? "size-4" : "size-3.5"} strokeWidth={voted ? 2.75 : 2} aria-hidden />
      <span>{count}</span>
    </button>
  );
}
