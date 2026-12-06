/**
 * GOLD BIG-MONEY POSITIONING — CFTC Commitments of Traders (disaggregated, futures only), COMEX gold
 * (contract code 088691). Free official data, weekly: positions as of Tuesday, published Friday.
 * Context for days-to-weeks, NOT a short-term signal.
 * COT index = where managed-money net position sits in its own 3-year range (0% = lowest, 100% = highest).
 */
const URL = "https://publicreporting.cftc.gov/resource/72hh-3qpy.json";
let cache: { at: number; v: any } | null = null;

const n = (x: any) => Number(x) || 0;
export async function getGoldCot() {
  if (cache && Date.now() - cache.at < 6 * 3600_000) return cache.v;
  try {
    const q = `${URL}?$where=cftc_contract_market_code='088691'&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=160`;
    const r = await fetch(q, { signal: AbortSignal.timeout(15_000), headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`CFTC ${r.status}`);
    const rows: any[] = await r.json();
    if (!rows.length) throw new Error("no rows");
    const net = (x: any) => n(x.m_money_positions_long_all) - n(x.m_money_positions_short_all);
    const last = rows[0];
    const hist = rows.slice(0, 156).map(net);
    const mn = Math.min(...hist), mx = Math.max(...hist);
    const mmNet = net(last);
    const mmChg = n(last.change_in_m_money_long_all) - n(last.change_in_m_money_short_all);
    const swapNet = n(last.swap_positions_long_all) - n(last.swap__positions_short_all);
    const swapChg = n(last.change_in_swap_long_all) - n(last.change_in_swap_short_all);
    const prodNet = n(last.prod_merc_positions_long) - n(last.prod_merc_positions_short);
    const cotIndex = mx > mn ? Math.round(((mmNet - mn) / (mx - mn)) * 100) : 50;
    const trend4 = rows.length >= 5 ? mmNet - net(rows[4]) : null;
    const reportDate = String(last.report_date_as_yyyy_mm_dd).slice(0, 10);
    const v = {
      source: "CFTC Commitments of Traders (disaggregated, futures only) · COMEX gold",
      report_date: reportDate,
      note: "Positions as of Tuesday, published Friday. Context for days to weeks, not a short-term signal. 1 contract = 100 oz.",
      open_interest: n(last.open_interest_all), open_interest_change: n(last.change_in_open_interest_all),
      managed_money: {
        label: "Hedge funds (managed money)",
        long: n(last.m_money_positions_long_all), short: n(last.m_money_positions_short_all), net: mmNet, net_change: mmChg,
        net_change_4w: trend4, long_pct_oi: n(last.pct_of_oi_m_money_long_all), short_pct_oi: n(last.pct_of_oi_m_money_short_all),
        cot_index_3y: cotIndex, range_3y: { min: mn, max: mx },
      },
      swap_dealers: { label: "Banks / swap dealers", net: swapNet, net_change: swapChg },
      producers: { label: "Producers / merchants", net: prodNet },
      history: rows.slice(0, 26).map(x => ({ date: String(x.report_date_as_yyyy_mm_dd).slice(0, 10), mm_net: net(x) })).reverse(),
    };
    cache = { at: Date.now(), v };
    return v;
  } catch (e: any) {
    return cache?.v ?? { error: `CFTC data unavailable right now (${e?.message || "error"}).` };
  }
}
