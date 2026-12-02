import "server-only";
import { and, asc, desc, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { accountSnapshots, adInsightsDaily, igStories, smmMonths, socialPostSnapshots, socialPosts } from "@/db/schema";
import { META } from "@/lib/config";
import { localDate } from "@/lib/dates";
import { graph } from "@/lib/meta/client";
import { directForMonth } from "@/lib/meta/direct";
import { MANUAL_FIELDS, nextMonth, prevMonth, type SmmData, type SmmRow } from "@/lib/smm-calc";

/** Organic/paid views typed in from Meta Business Suite are exact; the total follows them. */
function withSplit(d: SmmData, own: SmmData): SmmData {
  if (own.viewsOrganic === undefined && own.viewsPaid === undefined) return d;
  const out = { ...d, viewsEstimated: false };
  if (out.viewsOrganic !== undefined && out.viewsPaid !== undefined) out.viewsTotal = out.viewsOrganic + out.viewsPaid;
  return out;
}

/** When organic views were typed in from Business Suite, say how far the automatic estimate was. */
function compareNote(notes: Record<string, string>, data: SmmData, own: SmmData) {
  if (own.viewsOrganic === undefined || data.viewsOrganic === undefined || !own.viewsOrganic) return notes;
  const diff = (data.viewsOrganic - own.viewsOrganic) / own.viewsOrganic;
  const f = new Intl.NumberFormat("uk-UA");
  return {
    ...notes,
    viewsOrganic: `Вписано з Business Suite. Автоматична оцінка: ${f.format(data.viewsOrganic)} (${diff > 0 ? "+" : ""}${Math.round(diff * 100)}%)`,
  };
}

/** All months, oldest first, with hand-typed values laid over what was loaded. */
export async function loadSmm(): Promise<SmmRow[]> {
  const rows = await db.select().from(smmMonths).orderBy(asc(smmMonths.month));
  const current = localDate().slice(0, 7);
  return rows.map((r) => ({
    month: r.month,
    source: r.source === "report" ? "report" : "meta",
    d: withSplit({ ...(r.data as SmmData), ...(r.overrides as SmmData) }, r.overrides as SmmData),
    notes: compareNote(r.notes ?? {}, r.data as SmmData, r.overrides as SmmData),
    manual: Object.keys(r.overrides ?? {}),
    partial: r.month >= current,
  }));
}

/** Save what a person typed in for a month. An empty value removes the hand-typed number. */
export async function saveSmmManual(month: string, values: Partial<Record<keyof SmmData, number | null>>) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Невірний місяць");
  const allowed = new Set(MANUAL_FIELDS.map((f) => f.key));
  const [row] = await db.select().from(smmMonths).where(eq(smmMonths.month, month));
  const overrides: Record<string, unknown> = { ...(row?.overrides ?? {}) };
  for (const [k, v] of Object.entries(values)) {
    if (!allowed.has(k as keyof SmmData)) continue;
    if (v === null || v === undefined || !Number.isFinite(v)) delete overrides[k];
    else overrides[k] = v;
  }
  await db
    .insert(smmMonths)
    .values({ month, overrides })
    .onConflictDoUpdate({ target: smmMonths.month, set: { overrides, updatedAt: new Date() } });
}

// ---------- loading from Meta ----------

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const monthStart = (m: string) => `${m}-01T00:00:00Z`;

type TotalValue = { name: string; total_value?: { value?: number; breakdowns?: { results?: { dimension_values: string[]; value: number }[] }[] } };

/** One account-insights call; returns {} instead of failing when Meta refuses a metric. */
async function igInsights(params: Record<string, string | number>) {
  try {
    const r = await graph<{ data: TotalValue[] }>(`${META.igUserId}/insights`, { metric_type: "total_value", period: "day", ...params });
    return r.data;
  } catch (e) {
    console.warn("[smm] insights refused:", params.metric, e instanceof Error ? e.message : e);
    return [];
  }
}

/** Meta answers at most 30 days per call, so a month is read in pieces; these metrics add up across pieces. */
const ADDITIVE = ["views", "likes", "comments", "saves", "shares", "total_interactions", "profile_views"];

async function igMonth(since: number, until: number) {
  const out: Record<string, number> = {};
  const notes: Record<string, string> = {};
  const MAX = 30 * 86400;
  for (let a = since; a < until; a += MAX) {
    const b = Math.min(until, a + MAX);
    // Asked one by one: if Meta has retired one metric (it did with profile_views), the others still come.
    for (const metric of ADDITIVE) {
      for (const row of await igInsights({ metric, since: a, until: b })) {
        const v = row.total_value?.value;
        if (typeof v === "number") out[row.name] = (out[row.name] ?? 0) + v;
      }
    }
    for (const row of await igInsights({ metric: "follows_and_unfollows", breakdown: "follow_type", since: a, until: b })) {
      for (const res of row.total_value?.breakdowns?.[0]?.results ?? []) {
        const key = res.dimension_values[0] === "FOLLOWER" ? "follows" : res.dimension_values[0] === "NON_FOLLOWER" ? "unfollows" : null;
        if (key) out[key] = (out[key] ?? 0) + res.value;
      }
    }
  }
  // Reach does not add up (the same person in two halves counts once), so it is one call over at most 30 days.
  const reachSince = Math.max(since, until - MAX);
  for (const row of await igInsights({ metric: "reach", since: reachSince, until })) {
    if (typeof row.total_value?.value === "number") out.reach = row.total_value.value;
  }
  if (reachSince > since) notes.reach = "Meta віддає охоплення максимум за 30 днів: тут останні 30 днів місяця";
  return { values: out, notes };
}

/**
 * Organic views of a month, from the dashboard's own daily snapshots of every post's insights: for each post,
 * its views at the end of the month minus its views at the end of the month before (0 if published this month),
 * plus the views of the month's stories. Post and story insights in the API carry no paid views, so the rest
 * of the account's views is the paid part.
 */
async function organicViews(fromIso: string, toIso: string, fromDay: string, toDay: string) {
  const [posts] = await db.execute<{ views: string | null; posts: string }>(sql`
    with last_in as (
      select distinct on (s.post_id) s.post_id, (s.metrics->>'views')::bigint as views
      from ${socialPostSnapshots} s join ${socialPosts} p on p.id = s.post_id and p.platform = 'ig'
      where s.date >= ${fromDay} and s.date < ${toDay} and s.metrics->>'views' is not null
      order by s.post_id, s.date desc
    ),
    last_before as (
      select distinct on (s.post_id) s.post_id, (s.metrics->>'views')::bigint as views
      from ${socialPostSnapshots} s
      where s.post_id in (select post_id from last_in) and s.date < ${fromDay} and s.metrics->>'views' is not null
      order by s.post_id, s.date desc
    )
    select sum(greatest(0, i.views - coalesce(b.views, case when p.published_at >= ${fromIso}::timestamptz then 0 else i.views end)))::text as views,
           count(*)::text as posts
    from last_in i
    join ${socialPosts} p on p.id = i.post_id
    left join last_before b on b.post_id = i.post_id
  `).then((r) => ("rows" in r ? (r.rows as { views: string | null; posts: string }[]) : (r as unknown as { views: string | null; posts: string }[])));
  const [stories] = await db
    .select({ views: sql<string | null>`sum(${igStories.views})::text`, n: sql<number>`count(${igStories.views})::int` })
    .from(igStories)
    .where(and(gte(igStories.publishedAt, new Date(fromIso)), lt(igStories.publishedAt, new Date(toIso))));
  if (!Number(posts?.posts)) return null;
  return { views: Number(posts?.views ?? 0) + Number(stories?.views ?? 0), posts: Number(posts?.posts), stories: stories?.n ?? 0 };
}

/** Share of followers by city and the male/female split, as Instagram shows them today. */
async function demographics(followers: number | null) {
  const out: Pick<SmmData, "cities" | "male" | "female"> = {};
  const read = async (breakdown: string) => {
    try {
      const r = await graph<{ data: TotalValue[] }>(`${META.igUserId}/insights`, {
        metric: "follower_demographics",
        period: "lifetime",
        metric_type: "total_value",
        breakdown,
      });
      return r.data[0]?.total_value?.breakdowns?.[0]?.results ?? [];
    } catch (e) {
      console.warn("[smm] demographics:", e instanceof Error ? e.message : e);
      return [];
    }
  };
  const cities = await read("city");
  const base = followers || cities.reduce((s, c) => s + c.value, 0);
  if (cities.length && base) {
    out.cities = Object.fromEntries(
      [...cities]
        .sort((a, b) => b.value - a.value)
        .slice(0, 10)
        .map((c) => [c.dimension_values[0].split(",")[0].trim(), Math.round((c.value / base) * 1000) / 10]),
    );
  }
  const gender = await read("gender");
  const m = gender.find((g) => g.dimension_values[0] === "M")?.value ?? 0;
  const f = gender.find((g) => g.dimension_values[0] === "F")?.value ?? 0;
  if (m + f) {
    out.male = Math.round((m / (m + f)) * 1000) / 10;
    out.female = Math.round((1000 - out.male * 10)) / 10;
  }
  return out;
}

/** Followers on the last day of the month that the dashboard saw (or the latest, for the running month). */
async function followersAt(fromDay: string, toDay: string) {
  const [r] = await db
    .select({ followers: accountSnapshots.followers })
    .from(accountSnapshots)
    .where(
      and(
        eq(accountSnapshots.platform, "ig"),
        isNotNull(accountSnapshots.followers),
        gte(accountSnapshots.date, fromDay),
        lt(accountSnapshots.date, toDay),
      ),
    )
    .orderBy(desc(accountSnapshots.date))
    .limit(1);
  return r?.followers ?? null;
}

/**
 * Fill one month from Meta and the dashboard's own data. Months that came from the team's report
 * are left as they are: Meta no longer gives most of that history.
 */
export async function refreshSmmMonth(month: string) {
  const [existing] = await db.select().from(smmMonths).where(eq(smmMonths.month, month));
  if (existing?.source === "report") return { month, skipped: "історія зі звіту" };

  const from = `${month}-01`;
  const to = `${nextMonth(month)}-01`;
  const today = localDate();
  const running = today < to;

  const since = unix(monthStart(month));
  const until = running ? Math.floor(Date.now() / 1000) : unix(monthStart(nextMonth(month)));
  const ig = await igMonth(since, until);
  const v = ig.values;
  const notes: Record<string, string> = { ...ig.notes };

  const [prev] = await db.select().from(smmMonths).where(eq(smmMonths.month, prevMonth(month)));
  const prevEnd = (prev?.overrides as SmmData | undefined)?.followersEnd ?? (prev?.data as SmmData | undefined)?.followersEnd ?? null;
  const followersEnd = await followersAt(from, to);
  const followersStart = prevEnd ?? (await followersAt(prevMonth(month) + "-01", from));

  const [ads] = await db
    .select({
      spend: sql<string>`coalesce(sum(${adInsightsDaily.spend}), 0)`,
      leads: sql<number>`coalesce(sum(${adInsightsDaily.leads}), 0)::int`,
      days: sql<number>`count(distinct ${adInsightsDaily.date})::int`,
    })
    .from(adInsightsDaily)
    .where(and(gte(adInsightsDaily.date, from), lt(adInsightsDaily.date, to)));

  const counts = await db
    .select({ type: socialPosts.contentType, n: sql<number>`count(*)::int` })
    .from(socialPosts)
    .where(and(eq(socialPosts.platform, "ig"), gte(socialPosts.publishedAt, new Date(monthStart(month))), lt(socialPosts.publishedAt, new Date(monthStart(nextMonth(month))))))
    .groupBy(socialPosts.contentType);
  const count = (...types: string[]) => counts.filter((c) => types.includes(c.type)).reduce((s, c) => s + c.n, 0);
  const [stories] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(igStories)
    .where(and(gte(igStories.publishedAt, new Date(monthStart(month))), lt(igStories.publishedAt, new Date(monthStart(nextMonth(month))))));

  const organic = await organicViews(monthStart(month), monthStart(nextMonth(month)), from, to);
  const direct = await directForMonth(monthStart(month), monthStart(nextMonth(month)));
  if (direct) {
    notes.directFromContent = "З контенту — розмови, що почалися з відповіді на сторіс або поширеного допису";
    if (direct.partialSince)
      notes.directNew = `Рахується з ${direct.partialSince.split("-").reverse().join(".")}, коли дашборд почав отримувати директ. За попередні дні місяця впишіть число вручну в «Ручні дані»`;
  }
  else {
    const last = (existing?.notes as Record<string, string> | undefined)?.directStatus;
    notes.directNew = last ? `Розмови з директу ще не завантажені. Остання спроба: ${last}` : "Розмови з директу ще не завантажені";
  }
  const lastStatus = (existing?.notes as Record<string, string> | undefined)?.directStatus;
  if (lastStatus) notes.directStatus = lastStatus;
  const viewsTotal = v.views ?? null;
  // The API has no organic/paid split of account views; organic comes from post and story insights (see organicViews).
  const viewsOrganic = organic && viewsTotal !== null ? Math.min(organic.views, viewsTotal) : null;
  const viewsPaid = viewsOrganic !== null && viewsTotal !== null ? viewsTotal - viewsOrganic : null;
  notes.viewsOrganic = organic
    ? `≈ оцінка: приріст переглядів ${organic.posts} дописів за місяць + перегляди ${organic.stories} сторіс. Точні цифри — у Meta Business Suite → Статистика → Обзор контенту; їх можна вписати в «Ручні дані»`
    : "Немає щоденної статистики дописів за цей місяць. Цифри з Meta Business Suite можна вписати в «Ручні дані»";
  if (viewsPaid !== null) notes.viewsPaid = "≈ оцінка: усі перегляди мінус органіка";

  const data: SmmData = {
    followersStart: followersStart ?? undefined,
    followersEnd: followersEnd ?? undefined,
    follows: v.follows,
    unfollows: v.unfollows,
    profileVisits: v.profile_views,
    viewsTotal: viewsTotal ?? undefined,
    viewsPaid: viewsPaid ?? undefined,
    viewsEstimated: viewsOrganic !== null ? true : undefined,
    viewsOrganic: viewsOrganic ?? undefined,
    reach: v.reach,
    likes: v.likes,
    comments: v.comments,
    saves: v.saves,
    shares: v.shares,
    interactions: v.total_interactions,
    carousels: count("carousel"),
    reels: count("reel", "video"),
    stories: stories?.n ?? 0,
    directNew: direct?.directNew,
    directFromContent: direct?.directFromContent,
    leads: ads?.days ? ads.leads : undefined,
    spend: ads?.days ? Math.round(Number(ads.spend) * 100) / 100 : undefined,
  };
  // Audience shares are a picture of "now": only the running month (or the one that just ended) gets them.
  const old = (existing?.data ?? {}) as SmmData;
  const demo = running || !old.cities ? await demographics(followersEnd) : {};
  const merged = { ...old, ...Object.fromEntries(Object.entries({ ...data, ...demo }).filter(([, x]) => x !== undefined)) };
  if (!merged.activeTime && prev) merged.activeTime = (prev.data as SmmData).activeTime;

  await db
    .insert(smmMonths)
    .values({ month, source: "meta", data: merged, notes })
    .onConflictDoUpdate({ target: smmMonths.month, set: { data: merged, notes, updatedAt: new Date() } });
  return { month, ok: true };
}

/** The running month, plus the one before it during the first week (Meta settles numbers a few days late). */
export async function refreshSmm() {
  const today = localDate();
  const month = today.slice(0, 7);
  const done = [await refreshSmmMonth(month)];
  if (Number(today.slice(8, 10)) <= 7) done.unshift(await refreshSmmMonth(prevMonth(month)));
  return { months: done };
}

/** Remember how the last attempt to read direct went, so the report can say it (not only the button). */
export async function recordDirectStatus(text: string) {
  const month = localDate().slice(0, 7);
  const stamped = `${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv", dateStyle: "short", timeStyle: "short" })} — ${text}`;
  await db
    .insert(smmMonths)
    .values({ month, notes: { directStatus: stamped } })
    .onConflictDoUpdate({
      target: smmMonths.month,
      set: { notes: sql`${smmMonths.notes} || ${JSON.stringify({ directStatus: stamped })}::jsonb` },
    });
}

/** Direct comes from the webhook; this only reads how it is doing and records it for the report. Never throws. */
export async function syncDirect(): Promise<{ ok: boolean; text: string }> {
  const { directStatus } = await import("@/lib/meta/direct");
  let out: { ok: boolean; text: string };
  try {
    out = { ok: true, text: await directStatus() };
  } catch (e) {
    out = { ok: false, text: e instanceof Error ? e.message : String(e) };
  }
  await recordDirectStatus(out.text).catch(() => {});
  return out;
}
