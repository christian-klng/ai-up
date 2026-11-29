"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Loader2, Search, X } from "lucide-react";
import { searchCallMembersAction, type CallMemberOption } from "@/server/actions/calls";
import { Input } from "@/components/ui/input";
import { UserAvatar } from "@/components/shell/user-avatar";
import { MAX_CALL_INVITEES } from "@/lib/calls";
import { cn } from "@/lib/utils";

/**
 * Picks active members of the community for a private call. Searches on the server (debounced) –
 * the member list may be long, and the action leaves out oneself and bots. `excludeIds` are shown
 * as "already invited" and cannot be picked again; `room` is how many more fit into the call.
 */
export function MemberPicker({ value, onChange, excludeIds = [], room = MAX_CALL_INVITEES }: { value: CallMemberOption[]; onChange: (next: CallMemberOption[]) => void; excludeIds?: string[]; room?: number }) {
  const t = useTranslations("calls.picker");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CallMemberOption[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      void searchCallMembersAction(query).then((rows) => {
        if (cancelled) return;
        setResults(rows);
        setLoading(false);
      });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const chosen = new Set(value.map((m) => m.id));
  const excluded = new Set(excludeIds);
  const full = value.length >= room;
  const toggle = (m: CallMemberOption) => {
    if (excluded.has(m.id)) return;
    if (chosen.has(m.id)) onChange(value.filter((v) => v.id !== m.id));
    else if (!full) onChange([...value, m]);
  };

  return (
    <div className="grid gap-2">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((m) => (
            <li key={m.id} className="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 py-0.5 pl-1 pr-1.5 text-xs">
              <UserAvatar user={m} size={18} variant="thumb" />
              {m.name}
              <button type="button" onClick={() => toggle(m)} className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={t("remove", { name: m.name })}>
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("search")} className="pl-8" aria-label={t("search")} />
      </div>
      <div className="max-h-56 overflow-y-auto rounded-md border">
        {loading && results.length === 0 ? (
          <div className="flex items-center justify-center p-4 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
          </div>
        ) : results.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">{t("noResults")}</p>
        ) : (
          <ul className="divide-y">
            {results.map((m) => {
              const isExcluded = excluded.has(m.id);
              const isChosen = chosen.has(m.id);
              return (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => toggle(m)}
                    disabled={isExcluded || (full && !isChosen)}
                    aria-pressed={isChosen}
                    className={cn("flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm hover:bg-accent/60 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent", isChosen && "bg-accent/40")}
                  >
                    <UserAvatar user={m} size={24} variant="thumb" />
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {isExcluded ? <span className="text-xs text-muted-foreground">{t("alreadyInvited")}</span> : isChosen && <Check className="size-4 text-primary" />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{full ? t("max", { max: MAX_CALL_INVITEES }) : t("selected", { count: value.length })}</p>
    </div>
  );
}
