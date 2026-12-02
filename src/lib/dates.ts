/**
 * Business day boundaries. Meta reports days in the ad account's timezone (Dubai for ISTO), so "today",
 * "1 day" and "1 month" use the same clock; otherwise after midnight in Kyiv the dashboard still showed yesterday.
 * Change with NEXT_PUBLIC_APP_TIMEZONE in Vercel.
 */
export const APP_TIMEZONE = process.env.NEXT_PUBLIC_APP_TIMEZONE || "Asia/Dubai";

const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** YYYY-MM-DD of a moment in the app timezone. */
export function localDate(d: Date = new Date()) {
  return fmt.format(d);
}

/** YYYY-MM-DD `offset` days before today in the app timezone. */
export function daysAgo(offset: number) {
  const t = Date.parse(localDate() + "T00:00:00Z") - offset * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** Minutes since a moment (server render time). */
export function minutesSince(d: Date) {
  return Math.round((Date.now() - d.getTime()) / 60_000);
}

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIMEZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** How far the app timezone is ahead of UTC at a moment, in ms (Dubai: +4 h). */
function offsetMs(d: Date) {
  const p = Object.fromEntries(partsFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(d.getTime() / 1000) * 1000;
}

/** The moment a business day (YYYY-MM-DD) starts in the app timezone, so lead counts use the same days as Meta. */
export function dayStart(day: string): Date {
  const guess = new Date(day + "T00:00:00Z");
  return new Date(guess.getTime() - offsetMs(guess));
}

/** The moment the business day after `day` starts (exclusive end of a period). */
export function dayEnd(day: string): Date {
  return dayStart(new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10));
}
