"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";

const POLL_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Sidebar counts for the non-WhatsApp inbox channels. Neither channel keeps
 * read state, so:
 * - Instagram: threads whose latest message is inbound (awaiting a reply).
 * - Website: chats with activity in the last 24 hours.
 * RLS scopes both queries to the signed-in account.
 */
export function useChannelNavCounts({
  instagram,
  website,
}: {
  instagram: boolean;
  website: boolean;
}): { instagram: number; website: number } {
  const [counts, setCounts] = useState({ instagram: 0, website: 0 });

  useEffect(() => {
    if (!instagram && !website) return;
    const supabase = createClient();
    let cancelled = false;

    const load = async () => {
      const [ig, web] = await Promise.all([
        instagram
          ? supabase
              .from("instagram_threads")
              .select("last_message_at, last_inbound_at")
              .not("last_inbound_at", "is", null)
              .order("last_message_at", { ascending: false })
              .limit(1000)
          : null,
        website
          ? supabase
              .from("website_chat_sessions")
              .select("id", { count: "exact", head: true })
              .gte("last_message_at", new Date(Date.now() - DAY_MS).toISOString())
          : null,
      ]);
      if (cancelled) return;
      const awaiting = (ig?.data ?? []).filter(
        (row: { last_message_at: string; last_inbound_at: string | null }) =>
          !!row.last_inbound_at &&
          Date.parse(row.last_inbound_at) >= Date.parse(row.last_message_at),
      ).length;
      setCounts({
        instagram: instagram && !ig?.error ? awaiting : 0,
        website: website && !web?.error ? (web?.count ?? 0) : 0,
      });
    };

    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [instagram, website]);

  return counts;
}
