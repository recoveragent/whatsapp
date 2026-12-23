"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { alertCode, alertInGroup, describeAlertGroup, plural } from "@/lib/whatsapp/delivery-alerts";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import type { Notification } from "@/types";
import { Bell, CheckCheck, Loader2, UserPlus, TriangleAlert, Unplug } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

// Notification icons shared by assignments and delivery errors.
const TYPE_ICON: Record<Notification["type"], typeof Bell> = {
  conversation_assigned: UserPlus,
  message_failed: TriangleAlert,
  whatsapp_disconnected: Unplug,
  ai_credits_exhausted: TriangleAlert,
};

// `useSearchParams` (the `?code=` deep link from the delivery alerts menu)
// needs a Suspense boundary or the production build fails.
export default function NotificationsPage() {
  return (
    <Suspense fallback={null}>
      <NotificationsPageInner />
    </Suspense>
  );
}

/** Readable title for a delivery failure; other notifications keep theirs. */
function displayTitle(n: Notification): string {
  return n.type === "message_failed" ? describeAlertGroup(alertCode(n) ?? "other", [n]).title : n.title;
}

function NotificationsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { accountId } = useAuth();
  const [notifications, setNotifications] = useState<Notification[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const codeParam = searchParams.get("code");
  const [filter, setFilter] = useState(codeParam ? `code:${codeParam}` : "all");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (codeParam) setFilter(`code:${codeParam}`);
  }, [codeParam]);

  const load = useCallback(async () => {
    if (!accountId) return;
    const supabase = createClient();
    const { data, error: fetchErr } = await supabase
      .from("notifications")
      .select("*")
      .eq("account_id", accountId)
      .gte("created_at", new Date(Date.now() - 30 * 86400_000).toISOString())
      .order("created_at", { ascending: false })
      .limit(1000);
    if (fetchErr) {
      setError(fetchErr.message);
      return;
    }
    setNotifications((data ?? []) as Notification[]);
    setError(null);
  }, [accountId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  // Realtime — new assignments appear without a refresh, and a
  // "mark all read" fired from another tab/device stays in sync here.
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel("notifications-page")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `account_id=eq.${accountId}` },
        (payload) => {
          if (payload.eventType === "INSERT") {
            const row = payload.new as Notification;
            setNotifications((prev) => {
              if (!prev) return [row];
              if (prev.some((n) => n.id === row.id)) return prev;
              return [row, ...prev];
            });
          } else if (payload.eventType === "UPDATE") {
            const row = payload.new as Notification;
            setNotifications((prev) =>
              prev?.map((n) => (n.id === row.id ? { ...n, ...row } : n)) ??
              prev,
            );
          } else if (payload.eventType === "DELETE") {
            const oldRow = payload.old as Partial<Notification>;
            setNotifications(
              (prev) => prev?.filter((n) => n.id !== oldRow.id) ?? prev,
            );
          }
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [accountId]);

  const markRead = useCallback(
    async (id: string) => {
      // Optimistic — the row is already visually "read" by the time the
      // request lands, so the UI doesn't wait on the round-trip.
      setNotifications(
        (prev) =>
          prev?.map((n) =>
            n.id === id && !n.read_at
              ? { ...n, read_at: new Date().toISOString() }
              : n,
          ) ?? prev,
      );
      const supabase = createClient();
      const { error: updateErr } = await supabase
        .from("notifications")
        .update({ read_at: new Date().toISOString() })
        .eq("id", id)
        .is("read_at", null);
      if (updateErr) {
        toast.error("Failed to mark notification as read");
        load();
      }
    },
    [load],
  );

  const handleClick = useCallback(
    (n: Notification) => {
      if (!n.read_at) markRead(n.id);
      if (n.type === 'whatsapp_disconnected') {
        router.push('/settings?tab=whatsapp');
      } else if (n.conversation_id) {
        router.push(`/inbox?c=${n.conversation_id}`);
      }
    },
    [markRead, router],
  );

  const unreadIds = notifications?.filter((n) => !n.read_at).map((n) => n.id) ?? [];
  const visible = useMemo(
    () =>
      (notifications ?? []).filter((n) =>
        filter === "all" ||
        (filter.startsWith("code:")
          ? alertInGroup(n, filter.slice(5))
          : filter === "unread"
            ? !n.read_at
            : filter === "payment"
              ? alertInGroup(n, "131042")
              : n.type === filter),
      ),
    [notifications, filter],
  );
  const codeGroup = filter.startsWith("code:") ? filter.slice(5) : null;
  const visibleUnread = visible.filter((n) => !n.read_at).map((n) => n.id);

  const markVisibleRead = useCallback(async () => {
    if (visibleUnread.length === 0) return;
    const now = new Date().toISOString();
    const ids = new Set(visibleUnread);
    setNotifications((prev) => prev?.map((n) => (ids.has(n.id) && !n.read_at ? { ...n, read_at: now } : n)) ?? prev);
    const supabase = createClient();
    for (let i = 0; i < visibleUnread.length; i += 100) {
      const { error: updateErr } = await supabase
        .from("notifications")
        .update({ read_at: now })
        .in("id", visibleUnread.slice(i, i + 100))
        .is("read_at", null);
      if (updateErr) {
        toast.error("Failed to mark notifications as read");
        load();
        return;
      }
    }
  }, [visibleUnread, load]);

  const markAllRead = useCallback(async () => {
    if (unreadIds.length === 0) return;
    setMarkingAll(true);
    const now = new Date().toISOString();
    setNotifications(
      (prev) => prev?.map((n) => (n.read_at ? n : { ...n, read_at: now })) ?? prev,
    );
    const supabase = createClient();
    const { error: updateErr } = await supabase
      .from("notifications")
      .update({ read_at: now })
      .eq("account_id", accountId)
      .gte("created_at", new Date(Date.now() - 30 * 86400_000).toISOString())
      .is("read_at", null);
    setMarkingAll(false);
    if (updateErr) {
      toast.error("Failed to mark all as read");
      load();
    }
  }, [unreadIds.length, load, accountId]);

  if (error) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" onClick={() => window.location.reload()}>
          Retry
        </Button>
      </div>
    );
  }

  if (notifications === null) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Notifications</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            WhatsApp delivery failures and conversation assignments from the last 30 days.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={unreadIds.length === 0 || markingAll}
          onClick={markAllRead}
        >
          {markingAll ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <CheckCheck className="h-4 w-4" />
          )}
          Mark all as read
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-2 text-sm">Show
        <select value={filter} onChange={(event) => { setFilter(event.target.value); if (codeParam) router.replace("/notifications"); }} className="rounded-md border bg-background px-3 py-2">
          {codeGroup && (
            <option value={filter}>{describeAlertGroup(codeGroup, visible).title}</option>
          )}
          <option value="all">All notifications</option>
          <option value="message_failed">Message failures</option>
          <option value="payment">Meta payment issues</option>
          <option value="whatsapp_disconnected">Connection issues</option>
          <option value="unread">Unread</option>
        </select>
      </label>
        {filter !== "all" && filter !== "unread" && visibleUnread.length > 0 && (
          <Button variant="outline" size="sm" onClick={markVisibleRead}>
            <CheckCheck className="h-4 w-4" />
            Mark {plural(visibleUnread.length, "shown alert")} as read
          </Button>
        )}
      </div>
      {codeGroup && visible.length > 0 && (
        <p className="text-sm text-muted-foreground">
          {describeAlertGroup(codeGroup, visible).hint}
        </p>
      )}
      {visible.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/40">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
            <Bell className="h-6 w-6 text-primary" />
          </div>
          <p className="mt-3 text-sm font-medium text-foreground">
            No matching notifications
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Delivery failures and new conversation assignments will appear here.
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {visible.map((n) => {
            const Icon = TYPE_ICON[n.type] ?? Bell;
            const isUnread = !n.read_at;
            return (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => handleClick(n)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-xl border p-4 text-left transition-colors",
                    isUnread
                      ? "border-primary/30 bg-primary/5 hover:border-primary/50"
                      : "border-border bg-card hover:border-border/70",
                  )}
                >
                  <div
                    className={cn(
                      "flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg",
                      isUnread ? "bg-primary/15" : "bg-muted",
                    )}
                    aria-hidden
                  >
                    <Icon
                      className={cn(
                        "h-5 w-5",
                        isUnread ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "truncate text-sm font-semibold",
                          isUnread ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {displayTitle(n)}
                      </span>
                      {isUnread && (
                        <span
                          aria-label="Unread"
                          className="h-2 w-2 flex-shrink-0 rounded-full bg-primary"
                        />
                      )}
                    </div>
                    {n.body && (
                      <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                        {n.body}
                      </p>
                    )}
                    <p className="mt-1 text-[11px] text-muted-foreground/70">
                      {formatDistanceToNow(new Date(n.created_at), {
                        addSuffix: true,
                      })}
                    </p>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
