// Read-only adapters for each prediction-market venue. Every adapter returns
// normalized markets so ranking and output never depend on venue quirks.

export type Venue = "polymarket" | "kalshi" | "limitless" | "manifold" | "jupiter";

export interface Market {
  venue: Venue;
  market_ref: string;
  title: string;
  event_title: string | null;
  yes_price: number | null;
  no_price: number | null;
  volume: number | null;
  volume_unit: "USD" | "USDC" | "contracts" | "MANA";
  closes_at: string | null;
  url: string;
  /** Venue taker fee for buying one YES contract at yes_price, in USD (null = not known). */
  yes_fee?: number | null;
  /** Jupiter only: where the liquidity comes from (Polymarket or Kalshi), and whether it can be bought on Solana now. */
  source?: string | null;
  tradable?: boolean;
}

// ---- Trading fees (each venue's own published rule, checked 2026-11-12) ------------------
// Polymarket: fee = rate x p x (1-p) per share; the rate comes with each market (feeSchedule).
// Kalshi: fee = 0.07 x multiplier x p x (1-p) per contract ("quadratic" series).
// Limitless: new venues 5% x (1-p) of the USDC value; legacy order books a buy fee of 3% up to
// 50c, falling to 0.4% (paid in contracts); AMM markets a flat 0.4%.
const quad = (rate: number, p: number | null) => (p == null ? null : rate * p * (1 - p));
const LIMITLESS_LEGACY_BUY: [number, number][] = [[0.5, 0.03], [0.55, 0.0252], [0.6, 0.0213], [0.65, 0.018], [0.7, 0.0151], [0.75, 0.0126], [0.8, 0.0105], [0.85, 0.0085], [0.9, 0.0068], [0.95, 0.0053], [0.99, 0.0042], [1, 0.004]];
function limitlessFee(s: any, p: number | null): number | null {
  if (p == null) return null;
  if (s?.metadata?.fee === false) return 0;
  if (s?.tradeType === "amm") return 0.004 * p;
  if (s?.venue?.feeModule) return 0.05 * p * (1 - p);
  let pct = 0.03;
  for (let i = 1; i < LIMITLESS_LEGACY_BUY.length; i++) {
    const [p0, f0] = LIMITLESS_LEGACY_BUY[i - 1]!, [p1, f1] = LIMITLESS_LEGACY_BUY[i]!;
    if (p > p0 && p <= p1) pct = f0 + ((f1 - f0) * (p - p0)) / (p1 - p0);
  }
  return (p * pct) / (1 - pct); // the fee is taken in contracts, so each contract you keep costs a little more
}

export const VENUES: Record<Venue, { name: string; trust: "regulated" | "high" | "medium" | "play_money"; trustScore: number; money: string; note: string }> = {
  kalshi: { name: "Kalshi", trust: "regulated", trustScore: 1, money: "USD", note: "CFTC-regulated US exchange." },
  polymarket: { name: "Polymarket", trust: "high", trustScore: 0.9, money: "USDC", note: "Largest crypto prediction market by volume; UMA-resolved." },
  limitless: { name: "Limitless", trust: "medium", trustScore: 0.7, money: "USDC", note: "Base-chain prediction market; smaller liquidity." },
  manifold: { name: "Manifold", trust: "play_money", trustScore: 0.3, money: "MANA", note: "Play money (mana), not withdrawable. Useful as a crowd signal only." },
  jupiter: { name: "Jupiter", trust: "high", trustScore: 0.85, money: "USDC", note: "Polymarket and Kalshi liquidity on Solana; buy in USDC from a Solana wallet." },
};

export const HOSTS = {
  polymarketGamma: "gamma-api.polymarket.com",
  polymarketClob: "clob.polymarket.com",
  kalshi: "api.elections.kalshi.com",
  limitless: "api.limitless.exchange",
  manifold: "api.manifold.markets",
  jupiter: "api.jup.ag",
} as const;

const TIMEOUT_MS = 4000;

export async function getJson(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "market-radar-near" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
  return res.json();
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const round = (v: number | null, digits = 4) => (v == null ? null : Number(v.toFixed(digits)));
export const iso = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  // Normalizes "2026-10-17 14:00:00+00" (Polymarket) into a parseable timestamp.
  const d = typeof v === "number" ? new Date(v) : new Date(String(v).replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const parseList = (v: unknown): unknown[] => {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};
const q = encodeURIComponent;

// ---- Polymarket ----------------------------------------------------------

function polymarketMarket(m: any, event: any): Market | null {
  if (!m || m.closed || m.active === false || m.archived) return null;
  const outcomes = parseList(m.outcomes).map(String);
  const prices = parseList(m.outcomePrices).map(num);
  const yesIdx = outcomes.findIndex((o) => o.toLowerCase() === "yes");
  const label = m.groupItemTitle ? `${event?.title ?? m.question} — ${m.groupItemTitle}` : m.question;
  return {
    venue: "polymarket",
    market_ref: String(m.slug),
    title: String(m.question ?? label),
    event_title: event?.title ?? null,
    yes_price: round(yesIdx >= 0 ? prices[yesIdx] ?? null : prices[0] ?? null),
    no_price: round(yesIdx >= 0 ? prices[1 - yesIdx] ?? null : prices[1] ?? null),
    volume: round(num(m.volumeNum ?? m.volume), 0),
    volume_unit: "USD",
    closes_at: iso(m.endDate),
    url: `https://polymarket.com/event/${event?.slug ?? m.slug}`,
    yes_fee: (() => {
      const p = round(yesIdx >= 0 ? prices[yesIdx] ?? null : prices[0] ?? null);
      if (m.feesEnabled === false) return 0;
      const rate = num(m.feeSchedule?.rate);
      return rate != null ? quad(rate, p) : null;
    })(),
  };
}

export async function searchPolymarket(query: string): Promise<Market[]> {
  const data = await getJson(`https://${HOSTS.polymarketGamma}/public-search?q=${q(query)}&limit_per_type=10&events_status=active&sort=volume&ascending=false`);
  const out: Market[] = [];
  for (const event of data?.events ?? []) {
    if (event.closed) continue;
    for (const m of event.markets ?? []) {
      const market = polymarketMarket(m, event);
      if (market) out.push(market);
    }
  }
  return out;
}

export async function getPolymarket(slug: string): Promise<Market | null> {
  const data = await getJson(`https://${HOSTS.polymarketGamma}/markets?slug=${q(slug)}`);
  const m = Array.isArray(data) ? data[0] : null;
  return m ? polymarketMarket(m, m.events?.[0]) : null;
}

// ---- Kalshi --------------------------------------------------------------

function kalshiMarket(m: any, series: any): Market | null {
  if (!m || (m.result && m.result !== "") || (m.status && !["active", "open"].includes(m.status))) return null;
  const ask = num(m.yes_ask_dollars) ?? (num(m.yes_ask) != null ? num(m.yes_ask)! / 100 : null);
  const bid = num(m.yes_bid_dollars) ?? (num(m.yes_bid) != null ? num(m.yes_bid)! / 100 : null);
  const noAsk = num(m.no_ask_dollars);
  const seriesTicker = String(series?.series_ticker ?? m.series_ticker ?? m.event_ticker ?? m.ticker).split("-")[0]!;
  return {
    venue: "kalshi",
    market_ref: String(m.ticker),
    title:
      series?.event_title && /\b(wins|is the result)$/i.test(String(m.title))
        ? `${series.event_title}: ${m.title}`
        : m.yes_sub_title || m.yes_subtitle
          ? `${m.title ?? series?.event_title} — ${m.yes_sub_title || m.yes_subtitle}`
          : String(m.title ?? series?.event_title),
    event_title: series?.event_title ? [series.event_title, series.event_subtitle].filter(Boolean).join(" ") : null,
    yes_price: round(ask),
    no_price: round(noAsk ?? (bid != null ? 1 - bid : null)),
    volume: round(num(m.volume) ?? num(series?.total_volume), 0),
    volume_unit: "contracts",
    closes_at: iso(m.close_ts ?? m.close_time),
    url: `https://kalshi.com/markets/${seriesTicker.toLowerCase()}`,
    // "quadratic" and "quadratic_with_maker_fees" charge takers the same; "fee_free" charges nothing.
    yes_fee: /free/i.test(String(series?.fee_type ?? "")) ? 0
      : /quadratic/i.test(String(series?.fee_type ?? "quadratic")) ? quad(0.07 * (num(series?.fee_multiplier) ?? 1), ask) : null,
  };
}

export async function searchKalshi(query: string): Promise<Market[]> {
  const data = await getJson(`https://${HOSTS.kalshi}/v1/search/series?query=${q(query)}&page_size=10`);
  const out: Market[] = [];
  for (const series of data?.current_page ?? []) {
    for (const m of (series.markets ?? []).slice(0, 4)) {
      const market = kalshiMarket(m, series);
      if (market) out.push(market);
    }
  }
  return out;
}

export async function getKalshi(ticker: string): Promise<Market | null> {
  const data = await getJson(`https://${HOSTS.kalshi}/trade-api/v2/markets/${q(ticker)}`);
  return data?.market ? kalshiMarket(data.market, null) : null;
}

// ---- Limitless -----------------------------------------------------------

function limitlessMarkets(m: any): Market[] {
  const subs: any[] = m.markets?.length ? m.markets : [m];
  return subs
    .filter((s) => !s.expired && s.status !== "RESOLVED")
    .map((s) => {
      const prices = parseList(s.prices).map(num);
      const sub = s !== m;
      return {
        venue: "limitless" as const,
        market_ref: String(s.slug),
        title: sub ? `${m.title} — ${s.title}` : String(m.title),
        event_title: sub ? String(m.title) : null,
        yes_price: round(prices[0] ?? null),
        no_price: round(prices[1] ?? null),
        volume: round(num(s.volumeFormatted ?? m.volumeFormatted), 0),
        volume_unit: "USDC" as const,
        closes_at: iso(s.expirationTimestamp ?? m.expirationTimestamp),
        url: `https://limitless.exchange/markets/${m.slug}`,
        yes_fee: limitlessFee({ ...m, ...s }, prices[0] ?? null),
      };
    });
}

export async function searchLimitless(query: string): Promise<Market[]> {
  const data = await getJson(`https://${HOSTS.limitless}/markets/search?query=${q(query)}&limit=10`);
  return (data?.markets ?? []).flatMap(limitlessMarkets).slice(0, 20);
}

export async function getLimitless(slug: string): Promise<Market | null> {
  const data = await getJson(`https://${HOSTS.limitless}/markets/${q(slug)}`);
  return data ? limitlessMarkets(data).find((m) => m.market_ref === slug) ?? limitlessMarkets(data)[0] ?? null : null;
}

// ---- Manifold ------------------------------------------------------------

function manifoldMarket(m: any): Market | null {
  if (!m || m.isResolved || m.outcomeType !== "BINARY") return null;
  const p = num(m.probability);
  return {
    venue: "manifold",
    market_ref: String(m.slug ?? m.id),
    title: String(m.question),
    event_title: null,
    yes_price: round(p),
    no_price: round(p != null ? 1 - p : null),
    volume: round(num(m.volume), 0),
    volume_unit: "MANA",
    closes_at: iso(m.closeTime),
    url: String(m.url ?? `https://manifold.markets/market/${m.slug}`),
  };
}

export async function searchManifold(query: string): Promise<Market[]> {
  const data = await getJson(`https://${HOSTS.manifold}/v0/search-markets?term=${q(query)}&limit=10&filter=open&contractType=BINARY`);
  return (Array.isArray(data) ? data : []).map(manifoldMarket).filter((m): m is Market => m != null);
}

export async function getManifold(slug: string): Promise<Market | null> {
  return manifoldMarket(await getJson(`https://${HOSTS.manifold}/v0/slug/${q(slug)}`));
}

// ---- Jupiter Predict (Solana) -------------------------------------------------------------
// Jupiter routes orders to Polymarket and Kalshi liquidity and settles on Solana in USDC.
// Prices are micro-USD (1,000,000 = $1). With JUPITER_API_KEY (server side only) we use the keyed
// API; without it, Jupiter's keyless lite API, which has lower rate limits.
export const JUP_API = process.env.JUPITER_API_KEY ? "https://api.jup.ag/prediction/v1" : "https://lite-api.jup.ag/prediction/v1";
export const jupHeaders = (): Record<string, string> =>
  process.env.JUPITER_API_KEY ? { accept: "application/json", "x-api-key": process.env.JUPITER_API_KEY } : { accept: "application/json" };
export async function jupGet(path: string): Promise<any> {
  const res = await fetch(JUP_API + path, { headers: jupHeaders(), signal: AbortSignal.timeout(TIMEOUT_MS + 2000) });
  if (!res.ok) throw new Error(`Jupiter ${res.status}`);
  return res.json();
}
// Jupiter sends times as Unix seconds; iso() expects milliseconds or a date string.
const secs = (v: unknown) => (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)) ? (Number(v) < 1e12 ? Number(v) * 1000 : Number(v)) : v);
const micro = (v: unknown) => { const n = num(v); return n == null ? null : round(n / 1e6); };
export function jupiterMarket(m: any, event: any): Market | null {
  if (!m || m.status !== "open") return null;
  const et = event?.metadata?.title ?? event?.title ?? null;
  const mt = String(m.title ?? "");
  const single = !mt || /^(yes|no)$/i.test(mt) || mt === et;
  const p = m.pricing ?? {};
  const yes = micro(p.buyYesPriceUsd), no = micro(p.buyNoPriceUsd);
  if (yes == null && no == null) return null;
  return {
    venue: "jupiter",
    market_ref: String(m.marketId),
    title: single ? String(et ?? mt) : `${et} — ${mt}`,
    event_title: et,
    yes_price: yes,
    no_price: no,
    volume: round(num(p.volume) ?? num(event?.volumeUsd), 0),
    volume_unit: "USD",
    closes_at: iso(secs(m.closeTime ?? event?.metadata?.closeTime)),
    url: `https://jup.ag/prediction/${encodeURIComponent(String(event?.eventId ?? m.eventId ?? ""))}`,
    // Jupiter's fee is quadratic in price, highest at 50c: its own example (100 contracts at
    // $0.25 cost $1.32 in fees) gives 0.07 x p x (1-p) per contract, the same curve as Kalshi.
    yes_fee: quad(0.07, yes),
    source: m.provider === "polymarket" ? "Polymarket" : m.provider ? "Kalshi" : null,
    tradable: m.tradable !== false,
  };
}
export async function searchJupiter(query: string): Promise<Market[]> {
  const runs = await Promise.allSettled(["polymarket", "kalshi"].map((prov) => jupGet(`/events/search?query=${q(query.slice(0, 200))}&provider=${prov}&limit=6`)));
  const events = runs.flatMap((r) => (r.status === "fulfilled" ? r.value?.data ?? [] : [])).filter((e: any) => e?.isActive !== false);
  // Search returns events without their markets: fetch the markets of the top few events.
  const full = await Promise.allSettled(events.slice(0, 6).map((e: any) => (e.markets?.length ? e : jupGet(`/events/${q(String(e.eventId))}?includeMarkets=true`))));
  const out: Market[] = [];
  for (const r of full) {
    if (r.status !== "fulfilled") continue;
    const event = r.value?.data ?? r.value;
    // Big sports events carry hundreds of side markets (exact scores, props): keep the busiest few.
    const ms = (event?.markets ?? []).map((m: any) => jupiterMarket(m, event)).filter(Boolean) as Market[];
    out.push(...ms.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0)).slice(0, 12));
  }
  return out;
}
export async function getJupiter(marketId: string): Promise<Market | null> {
  const m = await jupGet(`/markets/${q(marketId)}`);
  return jupiterMarket(m?.data ?? m, null);
}

export const SEARCH: Record<Venue, (query: string) => Promise<Market[]>> = {
  polymarket: searchPolymarket,
  kalshi: searchKalshi,
  limitless: searchLimitless,
  manifold: searchManifold,
  jupiter: searchJupiter,
};

export const LOOKUP: Record<Venue, (ref: string) => Promise<Market | null>> = {
  polymarket: getPolymarket,
  kalshi: getKalshi,
  limitless: getLimitless,
  manifold: getManifold,
  jupiter: getJupiter,
};

// ---- Ranking ---------------------------------------------------------------

const STOP = new Set("a an the will be is are to of in on by for at and or what who when how does do did than this that with before after hit reach above below over under vs v fc".split(" "));

// Common short names that venues spell out in full.
const ALIASES: Record<string, string> = {
  psg: "Paris Saint-Germain",
  barca: "Barcelona",
  "man utd": "Manchester United",
  "man united": "Manchester United",
  "man city": "Manchester City",
  spurs: "Tottenham",
  inter: "Inter Milan",
  bayern: "Bayern Munich",
  btc: "Bitcoin",
  eth: "Ethereum",
};

// The part of a title that names the outcome: "PSG vs Barcelona: Barcelona wins" → "Barcelona wins".
export function outcomeLabel(m: Market): { label: string; fromTitle: boolean } {
  const parts = m.title.split(/: | — /);
  const last = parts[parts.length - 1]!;
  return parts.length > 1 && last.length <= 60 ? { label: last, fromTitle: false } : { label: m.title, fromTitle: true };
}

// True when every specific word of `phrase` (or its alias) appears in `text`.
export function mentions(text: string, phrase: string): boolean {
  const have = new Set(tokens(text));
  const want = tokens(phrase);
  return (
    want.length > 0 &&
    want.every((t) => have.has(t) || (ALIASES[t] != null && tokens(ALIASES[t]).every((a) => have.has(a))))
  );
}

export function expandAliases(text: string): string {
  let out = text;
  for (const [short, full] of Object.entries(ALIASES)) {
    out = out.replace(new RegExp(`\\b${short}\\b`, "gi"), full);
  }
  return out;
}

export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/\$?(\d+(?:\.\d+)?)\s*k\b/g, (_, n) => String(Number(n) * 1000))
    .replace(/[,$%?!.:;"'()]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

// Words too common to identify a market on their own ("election" matches every election).
const GENERIC = new Set(
  "election elections presidential president win wins winner price market next new year game match championship league odds".split(" "),
);
export const isSpecific = (t: string) => !GENERIC.has(t) && !/^\d+$/.test(t);

// Words people wrap around the actual topic ("prediction markets for ... using paybox").
const FILLER = new Set(
  ("prediction predictions predict market markets bet bets betting wager wagers odds using use via through paybox wallet " +
    "find show me give get list search look looking any are there is i im i'm want wanna can you please on about for my " +
    "place trade trading available live all best top some polymarket kalshi limitless manifold with a an to radar check ask question").split(" "),
);

// Strips filler words but keeps the user's casing, so names like "Tinubu" still read as names.
export function extractTopic(query: string): string {
  const kept = query
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "")));
  return kept.join(" ").trim() || query.trim();
}

// Capitalized words after the first ("Davido", "Tinubu") are treated as names the market must mention.
// The first word is skipped only when it is capitalized because it starts a question ("Will ...").
const QUESTION_START = /^(will|is|are|who|what|which|when|how|does|do|can|did)$/i;
export const names = (query: string) =>
  query
    .split(/\s+/)
    .filter((w, i) => /^[A-Z][\p{L}'-]+/u.test(w) && !(i === 0 && QUESTION_START.test(w)))
    .flatMap(tokens);

export function relevance(query: string, market: Market): number {
  const want = [...new Set(tokens(query))];
  if (!want.length) return 0;
  const have = new Set(tokens(`${market.title} ${market.event_title ?? ""}`));
  const matches = (t: string): boolean =>
    have.has(t) ||
    [...have].some((h) => h.length > 3 && t.length > 3 && (h.startsWith(t) || t.startsWith(h))) ||
    (ALIASES[t] != null && tokens(ALIASES[t]).some((a) => have.has(a)));
  const hits = want.filter(matches);
  // "PSG vs Barcelona": both sides of a matchup must appear, not just one team.
  const sides = query.split(/\s+(?:vs\.?|v\.?|versus|against)\s+/i);
  if (sides.length === 2 && !sides.every((side) => tokens(side).some(matches))) return 0;
  // When the query names something specific (a person, asset, team), at least one such word must match.
  if (want.some(isSpecific) && !hits.some(isSpecific)) return 0;
  const named = names(query).filter(isSpecific);
  if (named.length && !named.some((n) => hits.includes(n))) return 0;
  return hits.length / want.length;
}

export function score(query: string, m: Market): number {
  const rel = relevance(query, m);
  // Matching words in the market's own title beats matching only its parent event's title.
  const titleRel = relevance(query, { ...m, event_title: null });
  const vol = m.volume ? Math.min(1, Math.log10(m.volume + 1) / 7) * (m.volume_unit === "MANA" ? 0.3 : 1) : 0;
  return rel * 0.5 + titleRel * 0.2 + VENUES[m.venue].trustScore * 0.15 + vol * 0.15;
}
