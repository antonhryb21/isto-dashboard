/** Pure region matching (no database), so it can be tested. */

type RegionKeywords = { code: string; keywords: string[] };

function matches(hay: string, keyword: string) {
  const kw = keyword.toLowerCase().trim();
  if (!kw) return false;
  // Short keywords like "eu" must stand alone, not match inside "europe" or "museum".
  if (kw.length <= 3) return new RegExp(`(^|[^\\p{L}])${escape(kw)}([^\\p{L}]|$)`, "u").test(hay);
  return hay.includes(kw);
}

/**
 * Pick the region whose keyword appears in the given names, checked one name at a time in the
 * order given (campaign, then ad set, then form or sheet): a region named in the campaign wins
 * over one that only the form's name mentions, e.g. "Switzerland" campaign + "EU (CH)" form.
 */
export function detectRegion(all: RegionKeywords[], ...names: (string | null | undefined)[]): string | null {
  for (const name of names) {
    if (!name) continue;
    const hay = ` ${name.toLowerCase()} `;
    for (const r of all) if (r.keywords.some((k) => matches(hay, k))) return r.code;
  }
  return null;
}

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
