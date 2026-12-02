import { Suspense } from "react";
import Link from "next/link";
import { parseFilters } from "@/lib/filters";
import { listRegions } from "@/lib/regions";
import { adTotals, campaignTable, withCurrency } from "@/lib/queries";
import { fmtInt, fmtMoney, fmtPct } from "@/lib/format";
import { romiMath } from "@/lib/money";
import { MIN_SAMPLE, adStatusLabel, objectiveLabel } from "@/lib/ad-labels";
import { FilterBar } from "@/components/filter-bar";
import { Empty, Kpi, SectionTitle } from "@/components/kpi";

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function AdsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const { f, currencies } = await withCurrency(parseFilters(sp));
  const [regions, rows, prevRows, ad, adPrev] = await Promise.all([
    listRegions(),
    campaignTable(f),
    campaignTable({ ...f, from: f.prevFrom, to: f.prevTo }),
    adTotals(f),
    adTotals(f, f.prevFrom, f.prevTo),
  ]);
  const regionName = Object.fromEntries(regions.map((r) => [r.code, r.name]));
  const cur = ad.currency;
  const leadRows = rows.filter((r) => r.isLeadCampaign);
  const reachRows = rows.filter((r) => !r.isLeadCampaign);
  const reachSpend = reachRows.reduce((a, r) => a + r.spend, 0);
  const all = sumRows(rows, cur);
  const allPrev = sumRows(prevRows, cur);
  const leadTotal = sumRows(leadRows, cur);
  const leadPrev = sumRows(prevRows.filter((r) => r.isLeadCampaign), cur);
  const reachTotal = sumRows(reachRows, cur);
  const region = (code: string | null) => (code ? regionName[code] ?? code : <span className="text-faint" title="У назві кампанії немає слів жодного регіону. Додайте регіон або слова в Адмін → Регіони">без регіону</span>);

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle title="Реклама" sub="Кампанії Meta з результатами в CRM: скільки лідів стали якісними і дійшли до угоди." />
      <Suspense>
        <FilterBar currencies={currencies} currency={f.currency} regions={regions.map((r) => ({ value: r.code, label: r.name }))} showPlatform={false} />
      </Suspense>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Kpi label="Витрати" value={fmtMoney(ad.spend, cur)} current={ad.spend} previous={adPrev.spend} />
        <Kpi label="Покази" value={fmtInt(ad.impressions)} current={ad.impressions} previous={adPrev.impressions} />
        <Kpi label="Кліки" value={fmtInt(ad.linkClicks)} current={ad.linkClicks} previous={adPrev.linkClicks} hint={`CPC ${fmtMoney(ad.cpc, cur, 2)}`} />
        <Kpi label="Ліди (Meta)" value={fmtInt(ad.metaLeads)} current={ad.metaLeads} previous={adPrev.metaLeads} />
        <Kpi label="CPL (Meta)" value={fmtMoney(ad.cpl, cur)} current={ad.cpl} previous={adPrev.cpl} goodWhenDown />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="CTR" value={fmtPct(ad.ctr, 2)} current={ad.ctr} previous={adPrev.ctr} hint="кліки ÷ покази" />
        <Kpi label="CPM" value={fmtMoney(ad.cpm, cur, 1)} current={ad.cpm} previous={adPrev.cpm} goodWhenDown hint="за 1000 показів" />
        <Kpi label="Взаємодії" value={fmtInt(all.engagement)} current={all.engagement} previous={allPrev.engagement} hint={all.engagement ? `${fmtMoney(ad.spend / all.engagement, cur, 2)} за взаємодію` : undefined} />
        <Kpi label="Ліди CRM" value={fmtInt(all.crmTotal)} current={all.crmTotal} previous={allPrev.crmTotal} hint={all.crmTotal ? `${fmtMoney(leadTotal.spend / all.crmTotal, cur)} за лід` : undefined} />
        <Kpi label="Якісні" value={fmtInt(all.qualified)} current={all.qualified} previous={allPrev.qualified} hint={all.crmTotal ? `${fmtPct(all.qualified / all.crmTotal, 0)} лідів CRM` : undefined} />
        <Kpi
          label="Ціна якісного"
          value={all.qualified ? fmtMoney(leadTotal.spend / all.qualified, cur) : "—"}
          current={all.qualified ? leadTotal.spend / all.qualified : undefined}
          previous={allPrev.qualified ? leadPrev.spend / allPrev.qualified : undefined}
          hint="витрати кампаній на ліди ÷ якісні"
          goodWhenDown
          accent
        />
        <Kpi label="Угоди" value={fmtInt(all.won)} current={all.won} previous={allPrev.won} hint={all.revenue ? `виручка ${fmtMoney(all.revenue, cur)}` : undefined} />
        <Kpi
          label="ROMI"
          value={all.romi === null ? "—" : `${all.romi > 0 ? "+" : ""}${Math.round(all.romi * 100)}%`}
          current={all.romi ?? undefined}
          previous={allPrev.romi ?? undefined}
          hint="(виручка − витрати) ÷ витрати"
        />
      </div>

      {rows.length === 0 ? (
        <Empty>Даних про рекламу за цей період немає. Якщо це перший запуск, зачекайте першу синхронізацію.</Empty>
      ) : (
        <>
        {leadRows.length > 0 && (
        <div className="card overflow-x-auto">
          <div className="label px-5 pt-4">Кампанії на ліди · {leadRows.length}</div>
          <table className="data mt-2">
            <thead>
              <tr>
                <th>Кампанія</th>
                <th>Регіон</th>
                <th className="num">Витрати</th>
                <th className="num">CTR</th>
                <th className="num">Ліди Meta</th>
                <th className="num">CPL</th>
                <th className="num">Ліди CRM</th>
                <th className="num">Якісні</th>
                <th className="num">Ціна якісного</th>
                <th className="num">Угоди</th>
                <th className="num">Виручка</th>
                <th className="num">ROMI</th>
              </tr>
            </thead>
            <tbody>
              {leadRows.map((r) => (
                <tr key={r.id ?? r.name}>
                  <td className="max-w-80">
                    <Link
                      href={`/creatives?${new URLSearchParams({ ...flat(sp), campaign: r.id ?? "" })}`}
                      className="hover:text-accent"
                    >
                      {r.name}
                    </Link>
                    {adStatusLabel(r.status) && <span className="ml-2 text-[11px] text-faint">{adStatusLabel(r.status)}</span>}
                  </td>
                  <td className="text-muted">{region(r.region)}</td>
                  <td className="num">{fmtMoney(r.spend, r.currency)}</td>
                  <td className="num">{fmtPct(r.ctr, 2)}</td>
                  <td className="num">{fmtInt(r.metaLeads)}</td>
                  <td className="num">{r.cpl ? fmtMoney(r.cpl, r.currency) : "—"}</td>
                  <td className="num">{fmtInt(r.crm.total)}</td>
                  <td className="num">{fmtInt(r.crm.qualified)}</td>
                  <td className="num">
                    {!r.costPerQualified ? (
                      "—"
                    ) : r.crm.qualified < MIN_SAMPLE ? (
                      <span className="text-muted" title={`Лише ${r.crm.qualified} якісних: це орієнтир, а не результат. Висновки — від ${MIN_SAMPLE} якісних лідів`}>
                        ≈ {fmtMoney(r.costPerQualified, r.currency)}
                      </span>
                    ) : (
                      <span className="text-accent">{fmtMoney(r.costPerQualified, r.currency)}</span>
                    )}
                  </td>
                  <td className="num">{r.crm.won ? fmtInt(r.crm.won) : "—"}</td>
                  <td className="num" title={r.otherCurrency ? "Є угоди в іншій валюті — вони не враховані" : undefined}>
                    {r.revenue ? fmtMoney(r.revenue, r.currency) : "—"}
                    {r.otherCurrency && <span className="text-faint">*</span>}
                  </td>
                  <td className="num"><Romi value={r.romi} /></td>
                </tr>
              ))}
            </tbody>
            {leadRows.length > 1 && (
              <tfoot>
                <tr className="bg-panel-2 font-medium">
                  <td>Разом</td>
                  <td />
                  <td className="num">{fmtMoney(leadTotal.spend, cur)}</td>
                  <td className="num">{fmtPct(leadTotal.ctr, 2)}</td>
                  <td className="num">{fmtInt(leadTotal.metaLeads)}</td>
                  <td className="num">{leadTotal.metaLeads ? fmtMoney(leadTotal.spend / leadTotal.metaLeads, cur) : "—"}</td>
                  <td className="num">{fmtInt(leadTotal.crmTotal)}</td>
                  <td className="num">{fmtInt(leadTotal.qualified)}</td>
                  <td className="num">{leadTotal.qualified ? fmtMoney(leadTotal.spend / leadTotal.qualified, cur) : "—"}</td>
                  <td className="num">{leadTotal.won ? fmtInt(leadTotal.won) : "—"}</td>
                  <td className="num">{leadTotal.revenue ? fmtMoney(leadTotal.revenue, cur) : "—"}</td>
                  <td className="num"><Romi value={leadTotal.romi} /></td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        )}
        {reachRows.length > 0 && (
          <div className="card overflow-x-auto">
            <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pt-4">
              <div className="label">Охоплення і взаємодія · {reachRows.length}</div>
              <div className="text-[12px] text-faint">
                {fmtMoney(reachSpend, cur)} · {ad.spend ? fmtPct(reachSpend / ad.spend, 0) : "—"} бюджету. Ці кампанії не збирають ліди, тому їх оцінюють за ціною показів і взаємодії.
              </div>
            </div>
            <table className="data mt-2">
              <thead>
                <tr>
                  <th>Кампанія</th>
                  <th>Ціль</th>
                  <th>Регіон</th>
                  <th className="num">Витрати</th>
                  <th className="num">Покази</th>
                  <th className="num">CPM</th>
                  <th className="num">CTR</th>
                  <th className="num">Взаємодії</th>
                  <th className="num">Ціна взаємодії</th>
                </tr>
              </thead>
              <tbody>
                {reachRows.map((r) => (
                  <tr key={r.id ?? r.name}>
                    <td className="max-w-80">
                      <Link href={`/creatives?${new URLSearchParams({ ...flat(sp), campaign: r.id ?? "" })}`} className="hover:text-accent">
                        {r.name}
                      </Link>
                      {adStatusLabel(r.status) && <span className="ml-2 text-[11px] text-faint">{adStatusLabel(r.status)}</span>}
                    </td>
                    <td className="text-muted">{objectiveLabel(r.objective)}</td>
                    <td className="text-muted">{region(r.region)}</td>
                    <td className="num">{fmtMoney(r.spend, r.currency)}</td>
                    <td className="num">{fmtInt(r.impressions)}</td>
                    <td className="num">{r.cpm ? fmtMoney(r.cpm, r.currency, 1) : "—"}</td>
                    <td className="num">{fmtPct(r.ctr, 2)}</td>
                    <td className="num">{fmtInt(r.engagement)}</td>
                    <td className="num">{r.costPerEngagement ? fmtMoney(r.costPerEngagement, r.currency, 2) : "—"}</td>
                  </tr>
                ))}
              </tbody>
              {reachRows.length > 1 && (
                <tfoot>
                  <tr className="bg-panel-2 font-medium">
                    <td>Разом</td>
                    <td />
                    <td />
                    <td className="num">{fmtMoney(reachTotal.spend, cur)}</td>
                    <td className="num">{fmtInt(reachTotal.impressions)}</td>
                    <td className="num">{reachTotal.impressions ? fmtMoney((reachTotal.spend / reachTotal.impressions) * 1000, cur, 1) : "—"}</td>
                    <td className="num">{fmtPct(reachTotal.ctr, 2)}</td>
                    <td className="num">{fmtInt(reachTotal.engagement)}</td>
                    <td className="num">{reachTotal.engagement ? fmtMoney(reachTotal.spend / reachTotal.engagement, cur, 2) : "—"}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        </>
      )}
      <p className="text-[12px] text-faint">
        «Ліди Meta» — що рахує рекламний кабінет. «Ліди CRM» і «Якісні» — ліди з CRM, створені в цей період, з урахуванням статусів. «Виручка» — сума
        угод (статус Won) з лідів цієї кампанії; ROMI = (виручка − витрати) ÷ витрати. Угоди в іншій валюті, ніж кабінет, не додаються (позначені *).
        «≈» біля ціни якісного ліда означає, що якісних менше {MIN_SAMPLE}: цифра орієнтовна.
      </p>
    </div>
  );
}

export function Romi({ value }: { value: number | null }) {
  if (value === null) return <span className="text-faint">—</span>;
  return <span className={value >= 0 ? "text-good" : "text-bad"}>{`${value > 0 ? "+" : ""}${Math.round(value * 100)}%`}</span>;
}

type CampaignRow = Awaited<ReturnType<typeof campaignTable>>[number];

/** Totals of a set of campaigns: sums, with rates recomputed from the sums (not averaged). */
function sumRows(rows: CampaignRow[], currency: string) {
  const t = { spend: 0, impressions: 0, linkClicks: 0, metaLeads: 0, engagement: 0, crmTotal: 0, qualified: 0, won: 0 };
  const byCurrency: Record<string, number> = {};
  for (const r of rows) {
    t.spend += r.spend;
    t.impressions += r.impressions;
    t.linkClicks += r.linkClicks;
    t.metaLeads += r.metaLeads;
    t.engagement += r.engagement;
    t.crmTotal += r.crm.total;
    t.qualified += r.crm.qualified;
    t.won += r.crm.won;
    for (const [c, v] of Object.entries(r.crm.revenueByCurrency)) byCurrency[c] = (byCurrency[c] ?? 0) + v;
  }
  return { ...t, ctr: t.impressions ? t.linkClicks / t.impressions : 0, ...romiMath(t.spend, currency, byCurrency) };
}

function flat(sp: Record<string, string | string[] | undefined>) {
  return Object.fromEntries(Object.entries(sp).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
}
