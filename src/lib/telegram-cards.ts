import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { leadEvents, leadTelegramCards, leads, users } from "@/db/schema";
import { statusLabel } from "@/lib/statuses";
import { authorLabel, buildCardText, stripStatusBlocks, withCommentButton, type CardEntry } from "@/lib/telegram-cards-format";

/**
 * Tokens of the bots that post the lead cards (n8n): Dubai, then Romania. Only the bot that sent
 * a card can edit it, so each card is tried with these in turn.
 */
function botTokens() {
  return [process.env.TELEGRAM_LEADS_BOT_TOKEN, process.env.TELEGRAM_LEADS_BOT_TOKEN_RO].map((t) => (t ?? "").trim()).filter(Boolean);
}

export function telegramCardsEnabled() {
  return botTokens().length > 0;
}

/** Edit one card, with whichever lead bot sent it. */
async function editCard(tokens: string[], payload: Record<string, unknown>) {
  let last = "";
  for (const token of tokens) {
    const res = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (body.ok || /not modified/i.test(body.description ?? "")) return null;
    last = body.description ?? String(res.status);
  }
  return last || "no bot token";
}

/** Remember a card the bot posted. Repeating it for the same message changes nothing. */
export async function registerTelegramCard(input: {
  metaLeadId: string;
  chatId: string;
  messageId: number;
  text: string;
  replyMarkup?: unknown;
}) {
  const baseText = stripStatusBlocks(input.text);
  if (!baseText) return;
  await db
    .insert(leadTelegramCards)
    .values({
      metaLeadId: input.metaLeadId.replace(/^l:/, ""),
      chatId: input.chatId,
      messageId: input.messageId,
      baseText,
      replyMarkup: input.replyMarkup ?? null,
    })
    .onConflictDoNothing();
}

export type CardSyncResult = { updated: number; errors?: string[]; skipped?: string };

/**
 * Rebuild every Telegram card of a lead from its stored text plus the lead's status changes and comments,
 * in the bot's format, keeping the buttons. `skip` is the card the bot has just edited itself.
 * Never throws: a Telegram problem must not break a status change.
 */
export async function syncTelegramCards(leadId: string, skip?: { chatId: string; messageId: number }): Promise<CardSyncResult> {
  try {
    const tokens = botTokens();
    if (!tokens.length) return { updated: 0, skipped: "TELEGRAM_LEADS_BOT_TOKEN не задано" };

    const [lead] = await db.select({ metaLeadId: leads.metaLeadId }).from(leads).where(eq(leads.id, leadId)).limit(1);
    if (!lead?.metaLeadId) return { updated: 0 };
    const cards = await db.select().from(leadTelegramCards).where(eq(leadTelegramCards.metaLeadId, lead.metaLeadId));
    const targets = cards.filter((c) => !(skip && skip.chatId === c.chatId && skip.messageId === c.messageId));
    if (!targets.length) return { updated: 0 };

    const changes = await cardEntries(leadId);

    let updated = 0;
    const errors: string[] = [];
    for (const c of targets) {
      const error = await editCard(tokens, {
        chat_id: c.chatId,
        message_id: c.messageId,
        text: buildCardText(c.baseText, changes),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(c.replyMarkup ? { reply_markup: withCommentButton(c.replyMarkup) } : {}),
      });
      if (error) errors.push(`${c.chatId}/${c.messageId}: ${error}`);
      else updated++;
    }
    if (errors.length) console.error("telegram card sync", leadId, errors);
    return { updated, ...(errors.length ? { errors } : {}) };
  } catch (e) {
    console.error("telegram card sync failed", leadId, e);
    return { updated: 0, errors: [e instanceof Error ? e.message : String(e)] };
  }
}

/** The lead's status changes and comments, oldest first, with authors as the card shows them. */
async function cardEntries(leadId: string): Promise<CardEntry[]> {
  const events = await db
    .select()
    .from(leadEvents)
    .where(and(eq(leadEvents.leadId, leadId), inArray(leadEvents.type, ["status", "comment"])))
    .orderBy(asc(leadEvents.createdAt));

  const emails = [...new Set(events.map((e) => e.author).filter((a): a is string => !!a && a.includes("@") && !a.startsWith("telegram:")))];
  const names = new Map<string, string>();
  if (emails.length) {
    for (const u of await db.select({ email: users.email, name: users.name }).from(users).where(inArray(users.email, emails))) {
      if (u.name) names.set(u.email, u.name);
    }
  }
  return events.map((e): CardEntry =>
    e.type === "comment"
      ? { kind: "comment", text: e.text ?? "", author: authorLabel(e.author, names), at: e.createdAt }
      : { kind: "status", label: e.toValue ? statusLabel(e.toValue) : "", author: authorLabel(e.author, names), at: e.createdAt },
  );
}

/**
 * Full text for one card of a lead (its stored text plus the status and comment blocks), for the bot to put
 * on the card the button was pressed on. Null when that card is not known.
 */
export async function cardTextFor(leadId: string, metaLeadId: string, chatId: string, messageId: number) {
  const [card] = await db
    .select({ baseText: leadTelegramCards.baseText })
    .from(leadTelegramCards)
    .where(and(eq(leadTelegramCards.metaLeadId, metaLeadId), eq(leadTelegramCards.chatId, chatId), eq(leadTelegramCards.messageId, messageId)))
    .limit(1);
  if (!card) return null;
  return buildCardText(card.baseText, await cardEntries(leadId));
}
