// /api/jup : buy a prediction-market position on Solana through Jupiter's Prediction API.
// The API key, when set, stays on the server. Market Radar never signs or holds money: it asks Jupiter to
// build the transaction, the user's own Solana wallet signs and sends it, and we only read back
// the order status and the user's positions.
//
//   POST /api/jup?op=order     { owner, marketId, side: "YES"|"NO", usd }  -> { transaction, order, fees }
//   POST /api/jup?op=execute   { signedTransaction, context }            -> Jupiter submits it, returns the signature
//   GET  /api/jup?op=status&order=<orderPubkey>                            -> order status
//   GET  /api/jup?op=positions&owner=<wallet>                             -> open and settled positions
//   POST /api/jup?op=claim     { owner, position }                         -> { transaction } for a winning position
//   GET  /api/jup?op=search&q=..&provider=polymarket|kalshi              -> what Jupiter lists
//   GET  /api/jup?op=featured                                          -> live Jupiter markets for the home page
//   GET  /api/jup?op=region                                               -> can this visitor buy?
import { JUP_API, jupHeaders } from "./_venues.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// Jupiter refuses buy orders from these countries; we refuse them first, by the visitor's IP.
const BLOCKED = new Set(["US", "KR", "AU"]);
const MIN_USD = 5, MAX_USD = 500;
const isPubkey = (s: unknown) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

async function jup(path: string, init: RequestInit = {}) {
  const res = await fetch(JUP_API + path, {
    ...init,
    headers: { ...jupHeaders(), "content-type": "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.message || body?.error || `Jupiter answered ${res.status}`;
    throw Object.assign(new Error(String(msg).slice(0, 200)), { status: res.status === 429 ? 429 : 400, code: body?.code });
  }
  return body;
}

function country(req: any): string {
  return String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
}

async function body(req: any): Promise<any> {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try { return JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { return {}; }
}

export default async function handler(req: any, res: any) {
  const url = new URL(req.url, "http://x");
  const op = url.searchParams.get("op");
  const send = (code: number, data: unknown) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.setHeader("cache-control", "no-store"); res.end(JSON.stringify(data)); };
  try {
    if (op === "region") {
      const c = country(req);
      return send(200, { country: c || null, canBuy: !BLOCKED.has(c) });
    }

    if (op === "search") {
      // Jupiter's own search, trimmed: lets anyone check what Jupiter lists for a query.
      const qs = String(url.searchParams.get("q") || "").slice(0, 200);
      const provider = url.searchParams.get("provider") === "kalshi" ? "kalshi" : "polymarket";
      if (!qs) return send(400, { error: "Add ?q=" });
      const r = await jup(`/events/search?query=${encodeURIComponent(qs)}&provider=${provider}&limit=5`);
      return send(200, { pagination: r.pagination, events: (r.data ?? []).map((e: any) => ({ eventId: e.eventId, isActive: e.isActive, title: e.metadata?.title, markets: (e.markets ?? []).slice(0, 3).map((m: any) => ({ marketId: m.marketId, title: m.title, status: m.status, provider: m.provider, pricing: m.pricing, tradable: m.tradable })) })) });
    }

    if (op === "featured") {
      // A few live, liquid Jupiter markets with a real price on both sides, for the home page.
      const r = await jup(`/events?filter=trending&includeMarkets=true&start=0&end=12`);
      const rows: any[] = [];
      for (const e of r.data ?? []) {
        const m = (e.markets ?? []).filter((x: any) => x.status === "open").sort((a: any, b: any) => Number(b.pricing?.volume ?? 0) - Number(a.pricing?.volume ?? 0))[0];
        const y = Number(m?.pricing?.buyYesPriceUsd) / 1e6, n = Number(m?.pricing?.buyNoPriceUsd) / 1e6;
        if (!m || !(y > 0.05 && y < 0.95)) continue;
        const et = e.metadata?.title ?? "";
        rows.push({ eventId: e.eventId, title: m.title && !/^(yes|no)$/i.test(m.title) && m.title !== et ? `${et} — ${m.title}` : et, search: et, yes: y, no: n, source: m.provider === "polymarket" ? "Polymarket" : "Kalshi", volume: Number(e.volumeUsd ?? 0) });
        if (rows.length >= 5) break;
      }
      res.setHeader("cache-control", "public, s-maxage=60, stale-while-revalidate=300");
      res.statusCode = 200; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ rows }));
    }

    if (op === "order" && req.method === "POST") {
      const c = country(req);
      if (BLOCKED.has(c)) return send(451, { error: "Buying prediction markets through Jupiter isn't available in your country." });
      const b = await body(req);
      const usd = Number(b.usd);
      if (!isPubkey(b.owner)) return send(400, { error: "Connect a Solana wallet first." });
      if (typeof b.marketId !== "string" || !b.marketId || b.marketId.length > 120) return send(400, { error: "Unknown market." });
      if (b.side !== "YES" && b.side !== "NO") return send(400, { error: "Pick YES or NO." });
      if (!(usd >= MIN_USD && usd <= MAX_USD)) return send(400, { error: `Stake must be between $${MIN_USD} and $${MAX_USD}.` });
      const r = await jup("/orders", {
        method: "POST",
        body: JSON.stringify({
          ownerPubkey: b.owner, marketId: b.marketId, isYes: b.side === "YES", isBuy: true,
          depositAmount: String(Math.round(usd * 1e6)), depositMint: USDC,
        }),
      });
      const o = r.order ?? {};
      return send(200, {
        transaction: r.transaction, txMeta: r.txMeta, execution: r.execution ?? null,
        order: { orderPubkey: o.orderPubkey, positionPubkey: o.positionPubkey, contracts: o.contractsDecimal ?? o.contracts, newPayoutUsd: o.newPayoutUsd ?? null },
        fees: { totalUsd: o.estimatedTotalFeeUsd ?? null, protocolUsd: o.estimatedProtocolFeeUsd ?? null, venueUsd: o.estimatedVenueFeeUsd ?? null },
      });
    }

    if (op === "execute" && req.method === "POST") {
      // The wallet signed Jupiter's transaction; Jupiter submits it and returns the signature.
      const b = await body(req);
      if (typeof b.signedTransaction !== "string" || b.signedTransaction.length > 4000) return send(400, { error: "Missing signed transaction." });
      const r = await jup("/execute", { method: "POST", body: JSON.stringify({ signedTransaction: b.signedTransaction, ...(b.context && typeof b.context === "object" ? { context: b.context } : {}) }) });
      if (r.status !== "Success") return send(400, { error: r.error || "Jupiter couldn't submit the transaction." });
      return send(200, { signature: r.signature });
    }

    if (op === "status") {
      const order = url.searchParams.get("order");
      if (!isPubkey(order)) return send(400, { error: "Unknown order." });
      return send(200, await jup(`/orders/status/${order}`));
    }

    if (op === "positions") {
      const owner = url.searchParams.get("owner");
      if (!isPubkey(owner)) return send(400, { error: "Connect a Solana wallet first." });
      return send(200, await jup(`/positions?ownerPubkey=${owner}`));
    }

    if (op === "claim" && req.method === "POST") {
      const b = await body(req);
      if (!isPubkey(b.owner) || !isPubkey(b.position)) return send(400, { error: "Unknown position." });
      const r = await jup(`/positions/${b.position}/claim`, { method: "POST", body: JSON.stringify({ ownerPubkey: b.owner }) });
      return send(200, { transaction: r.transaction, txMeta: r.txMeta, execution: r.execution ?? null, payoutUsd: r.position?.payoutAmountUsd ?? null });
    }

    return send(404, { error: "Unknown operation." });
  } catch (e: any) {
    send(e.status ?? 500, { error: e.message ?? "Something went wrong.", code: e.code });
  }
}
