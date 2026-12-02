import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appState, igConversations } from "@/db/schema";
import { META } from "@/lib/config";
import { graphAsPage } from "@/lib/meta/client";

/**
 * Instagram direct for the SMM report. Meta times out listing this inbox, so contacts are recorded from the
 * webhook: every message someone sends arrives as an event, and the first one from a person is a new contact.
 */

type Paged<T> = { data: T[]; paging?: { next?: string } };

/** One messaging event of an "instagram" webhook entry. */
export type IgMessagingEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    is_echo?: boolean;
    reply_to?: { story?: unknown };
    attachments?: { type?: string }[];
  };
};

/** Instagram gives only the 20 latest messages of a conversation, so a longer thread's start is unknown. */
const VISIBLE = 20;
const CONTENT_ATTACHMENTS = new Set(["share", "story_mention", "ig_reel", "reel", "ig_post"]);
const STATE_KEY = "ig_direct_webhook";

/** Messages the person sent to us (not our own replies, not read receipts). */
export function incomingMessages(events: IgMessagingEvent[]) {
  return events.filter((e) => e.message && !e.message.is_echo && e.sender?.id && !isTestEvent(e));
}

/** The "Test" button in the app's Webhooks settings sends a sample with these made-up ids. */
export function isTestEvent(e: IgMessagingEvent) {
  return e.sender?.id === "12334" || e.recipient?.id === "23245";
}

/** The message replied to a story or shared a post or reel: the contact came from content. */
export function cameFromContent(e: IgMessagingEvent) {
  return Boolean(e.message?.reply_to?.story || e.message?.attachments?.some((a) => CONTENT_ATTACHMENTS.has(a.type ?? "")));
}

/** Note that Instagram webhook events arrive at all (shown in the report when direct stays empty). */
export async function noteWebhookEvents(total: number, incoming: number, test = false) {
  await db
    .insert(appState)
    .values({ key: STATE_KEY, value: { lastAt: new Date().toISOString(), events: total, incoming, test } })
    .onConflictDoUpdate({
      target: appState.key,
      set: {
        value: sql`jsonb_build_object(
          'lastAt', ${new Date().toISOString()}::text,
          'events', coalesce((${appState.value}->>'events')::int, 0) + ${total},
          'incoming', coalesce((${appState.value}->>'incoming')::int, 0) + ${incoming},
          'test', ${test})`,
        updatedAt: new Date(),
      },
    });
}

/**
 * Record the person behind a message. The first message we see from someone counts as the start of the
 * conversation; one small lookup then moves the start back if their conversation is older than that.
 */
export async function recordIncoming(e: IgMessagingEvent) {
  const sender = e.sender!.id!;
  const id = `u:${sender}`;
  const at = new Date(e.timestamp ?? Date.now());
  const inserted = await db
    .insert(igConversations)
    .values({ id, startedAt: at, fromContent: cameFromContent(e) })
    .onConflictDoNothing()
    .returning({ id: igConversations.id });
  if (!inserted.length) return false;
  try {
    const r = await graphAsPage<Paged<{ id: string; messages?: Paged<{ id: string; created_time: string }> }>>(`${META.pageId}/conversations`, {
      platform: "instagram",
      user_id: sender,
      fields: `id,messages.limit(${VISIBLE}){id,created_time}`,
    });
    const msgs = r.data[0]?.messages?.data ?? [];
    const oldest = msgs[msgs.length - 1];
    if (oldest && Date.parse(oldest.created_time) < at.getTime()) {
      // An old contact writing again, or a thread longer than what Instagram shows: not a new contact.
      await db
        .update(igConversations)
        .set({ startedAt: new Date(oldest.created_time), partial: msgs.length >= VISIBLE })
        .where(eq(igConversations.id, id));
    }
  } catch (err) {
    console.warn("[direct] conversation lookup failed; keeping the webhook time:", err instanceof Error ? err.message : err);
  }
  return true;
}

/** How the webhook is doing, in words for the report. */
export async function directStatus(): Promise<string> {
  const [s] = await db.select().from(appState).where(eq(appState.key, STATE_KEY));
  const [n] = await db.select({ n: sql<number>`count(*)::int` }).from(igConversations);
  if (!s) return "Meta ще не надіслала жодної події директу. Перевірте підписку вебхука Instagram на «messages» і режим застосунку (Live)";
  const v = s.value as { lastAt?: string; incoming?: number; test?: boolean };
  const when = v.lastAt ? new Date(v.lastAt).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", dateStyle: "short", timeStyle: "short" }) : "—";
  if (v.test && !v.incoming) return `тестова подія з налаштувань Meta дійшла ${when} — вебхук працює; справжніх повідомлень ще не було`;
  return `остання подія директу: ${when}; вхідних повідомлень: ${v.incoming ?? 0}; контактів записано: ${n?.n ?? 0}`;
}

/** New direct contacts and how many of them came from content, for a month ["2026-11-01", "2026-12-01"). */
export async function directForMonth(fromIso: string, toIso: string) {
  const [any] = await db.select({ n: sql<number>`count(*)::int`, since: sql<string | null>`min(${igConversations.seenAt})::text` }).from(igConversations);
  if (!any?.n) return null; // nothing recorded yet: leave the month empty rather than show 0
  const [r] = await db
    .select({
      total: sql<number>`count(*)::int`,
      content: sql<number>`count(*) filter (where ${igConversations.fromContent})::int`,
    })
    .from(igConversations)
    // A thread with 20+ visible messages may have started long before: it is not counted as a new contact.
    .where(
      sql`${igConversations.startedAt} >= ${fromIso}::timestamptz and ${igConversations.startedAt} < ${toIso}::timestamptz and not ${igConversations.partial}`,
    );
  // Recording began mid-month: the number covers only the days since then.
  const since = any.since ? new Date(any.since) : null;
  const partialSince = since && since > new Date(fromIso) && since < new Date(toIso) ? since.toISOString().slice(0, 10) : null;
  return { directNew: r?.total ?? 0, directFromContent: r?.content ?? 0, partialSince };
}
