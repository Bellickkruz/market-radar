// Buy a prediction-market position on Solana through Jupiter, from the user's own wallet.
// Jupiter builds the transaction (server proxy keeps the API key), the wallet signs and sends,
// and we follow the order until Jupiter's keepers fill it.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { Wallet } from "@wallet-standard/base";
import { canSignOnly, connect, onWalletsChange, signAndSend, signOnly, solanaWallets, type Connected } from "./lib/solana";

type Side = "YES" | "NO";
export interface JupMarket { market_ref: string; title: string; yes_price: number | null; no_price: number | null; source?: string | null; tradable?: boolean }

// Show a decimal near the ends (99.7¢, 0.4¢), where whole cents would hide the price.
const cents = (p: number | null) => (p == null ? "–" : `${Number.isInteger(Math.round(p * 1000) / 10) ? Math.round(p * 100) : (p * 100).toFixed(1)}¢`);
const money = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const solscan = (sig: string) => `https://solscan.io/tx/${sig}`;

// ---- one shared wallet connection for the whole page
let current: Connected | null = null;
const subs = new Set<() => void>();
const setCurrent = (c: Connected | null) => { current = c; subs.forEach((f) => f()); };
export function useSolanaWallet() {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => current);
}
function useWallets(): Wallet[] {
  const [list, setList] = useState<Wallet[]>(() => solanaWallets());
  useEffect(() => onWalletsChange(() => setList(solanaWallets())), []);
  return list;
}

/** Sign Jupiter's transaction and get it on chain: through Jupiter's /execute when the build asks
 * for it and the wallet can sign without sending, otherwise the wallet sends it itself. */
async function submit(me: Connected, built: { transaction: string; execution?: { context?: object } | null }): Promise<string> {
  if (built.execution && canSignOnly(me)) {
    const signedTransaction = await signOnly(me, built.transaction);
    const r = await api("op=execute", { signedTransaction, context: built.execution.context });
    return r.signature;
  }
  return signAndSend(me, built.transaction);
}

async function api(path: string, body?: object) {
  const res = await fetch(`/api/jup?${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `Request failed (${res.status})`);
  return j;
}

export function ConnectWallet() {
  const wallets = useWallets();
  const me = useSolanaWallet();
  const [err, setErr] = useState("");
  if (me) return (
    <p className="row small" style={{ gap: 8 }}>
      {me.wallet.icon && <img src={me.wallet.icon} alt="" width={18} height={18} />}
      Connected: <b>{short(me.address)}</b>
      <button className="link small" onClick={() => setCurrent(null)}>disconnect</button>
    </p>
  );
  if (!wallets.length) return (
    <p className="hint" style={{ marginTop: 0 }}>
      No Solana wallet found in this browser. Install <a href="https://phantom.com/download" target="_blank" rel="noreferrer">Phantom ↗</a> or <a href="https://solflare.com/download" target="_blank" rel="noreferrer">Solflare ↗</a>, then reload.
    </p>
  );
  return (
    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
      {wallets.map((w) => (
        <button key={w.name} className="chip" onClick={async () => { setErr(""); try { setCurrent(await connect(w)); } catch (e) { setErr(String((e as Error).message ?? e)); } }}>
          {w.icon && <img src={w.icon} alt="" width={16} height={16} style={{ verticalAlign: "-3px", marginRight: 6 }} />}{w.name}
        </button>
      ))}
      {err && <p className="err small">{err}</p>}
    </div>
  );
}

type Stage =
  | { s: "idle" }
  | { s: "building" } | { s: "signing" }
  | { s: "sent"; sig: string; order: string; status: string; fees?: string | null; payout?: string | null }
  | { s: "error"; msg: string };

export function SolanaBuy({ market, side }: { market: JupMarket; side: Side }) {
  const me = useSolanaWallet();
  const [usd, setUsd] = useState("10");
  const [stage, setStage] = useState<Stage>({ s: "idle" });
  const [region, setRegion] = useState<{ canBuy: boolean; country: string | null } | null>(null);
  useEffect(() => { api("op=region").then(setRegion).catch(() => setRegion({ canBuy: true, country: null })); }, []);

  const price = side === "YES" ? market.yes_price : market.no_price;
  const amount = Number(usd);
  const amountOk = isFinite(amount) && amount >= 5 && amount <= 500;
  const shares = amountOk && price ? amount / price : 0;
  const estFee = price ? 0.07 * price * (1 - price) * shares : 0;

  // Follow the order until Jupiter's keepers fill it (or it fails).
  useEffect(() => {
    if (stage.s !== "sent" || ["filled", "failed"].includes(stage.status)) return;
    const owner = me?.address;
    let live = true;
    const t = setInterval(async () => {
      try {
        const r = await api(`op=status&order=${stage.order}`);
        let st = String(r.status ?? r.data?.status ?? r.order?.status ?? "pending").toLowerCase();
        // Once the keepers fill it, the order account closes: if the position holds contracts, it's bought.
        if (st !== "filled" && st !== "failed" && owner) {
          const p = await api(`op=positions&owner=${owner}`).catch(() => null);
          const held = (p?.data ?? []).some((x: any) => x.marketId === market.market_ref && x.isYes === (side === "YES") && Number(x.contractsMicro ?? 0) > 0);
          if (held && !(r.order?.status === "created")) st = st.includes("partial") ? "partially_filled" : "filled";
        }
        if (live) setStage((x) => (x.s === "sent" ? { ...x, status: st } : x));
      } catch { /* not indexed yet: keep waiting */ }
    }, 3000);
    return () => { live = false; clearInterval(t); };
  }, [stage, me?.address]);

  const buy = async () => {
    if (!me) return;
    try {
      setStage({ s: "building" });
      const r = await api("op=order", { owner: me.address, marketId: market.market_ref, side, usd: amount });
      setStage({ s: "signing" });
      const sig = await submit(me, r);
      setStage({ s: "sent", sig, order: r.order.orderPubkey, status: "submitted", fees: r.fees?.totalUsd, payout: r.order?.newPayoutUsd });
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      setStage({ s: "error", msg: /reject|denied|cancel/i.test(msg) ? "You cancelled in your wallet. Nothing was sent." : msg });
    }
  };

  if (region && !region.canBuy) return (
    <div className="fund"><p className="hint">Buying through Jupiter isn't available from your country{region.country ? ` (${region.country})` : ""}. You can still compare prices here.</p></div>
  );

  if (stage.s === "sent") {
    const done = stage.status === "filled" || stage.status.includes("partial"), failed = stage.status === "failed";
    return (
      <div className="fund stack">
        <div className="deal">
          <b>{done ? `✅ Bought ${side} on Solana` : failed ? "❌ The order wasn't filled" : "⏳ Order sent, waiting for Jupiter to fill it…"}</b>
          <p className="small" style={{ margin: "6px 0 0" }}>
            {money(amount)} on <b>{side}</b> at about {cents(price)} · status: <b>{stage.status.replace(/_/g, " ")}</b>
            {stage.fees ? <> · fees {money(Number(stage.fees) / 1e6)}</> : null}
          </p>
          <p className="small" style={{ margin: "6px 0 0" }}><a href={solscan(stage.sig)} target="_blank" rel="noreferrer">See the transaction on Solscan ↗</a></p>
          {failed && <p className="hint">If it wasn't filled, Jupiter returns your USDC to your wallet.</p>}
        </div>
        <button className="btn small" onClick={() => setStage({ s: "idle" })}>Buy more</button>
      </div>
    );
  }

  return (
    <div className="fund stack">
      <div className="step">
        <span className="num">1</span>
        <div className="grow">
          <label htmlFor="jusd">How much USDC on <b>{side}</b>?</label>
          <div className="row">
            <input id="jusd" className="amt" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value.replace(/[^\d.]/g, ""))} />
            {[5, 10, 25, 50].map((n) => <button key={n} className={`chip ${amount === n ? "on" : ""}`} onClick={() => setUsd(String(n))}>${n}</button>)}
          </div>
          {!amountOk && <p className="err small">Jupiter's minimum is $5 (Market Radar caps a single buy at $500).</p>}
          {amountOk && price ? (
            <p className="hint">At {cents(price)} that's about <b>{shares.toFixed(1)} {side} contracts</b>, paying <b>{money(Math.floor(shares * 100) / 100)}</b> if {side} wins. Jupiter's trading fee is about {estFee < 0.01 ? "under 1¢" : money(estFee)}{market.source ? `; the order fills against ${market.source} liquidity` : ""}.</p>
          ) : null}
        </div>
      </div>
      <div className="step">
        <span className="num">2</span>
        <div className="grow">
          <label>Connect a Solana wallet holding USDC</label>
          <ConnectWallet />
        </div>
      </div>
      <div className={`step ${me && amountOk ? "" : "dim"}`}>
        <span className="num">3</span>
        <div className="grow">
          <button className="btn" disabled={!me || !amountOk || stage.s === "building" || stage.s === "signing" || market.tradable === false} onClick={buy}>
            {stage.s === "building" ? "Asking Jupiter…" : stage.s === "signing" ? "Approve in your wallet…" : `Buy ${side} for ${money(amountOk ? amount : 0)} on Solana`}
          </button>
          <p className="hint">Your wallet shows the exact transaction before anything is sent. Market Radar never holds your money or keys.</p>
          {stage.s === "error" && <p className="err small">{stage.msg}</p>}
        </div>
      </div>
    </div>
  );
}

interface Position {
  positionPubkey?: string; pubkey?: string; isYes: boolean; marketId?: string; marketTitle?: string; eventTitle?: string;
  contracts?: string | number; contractsDecimal?: string; totalCostUsd?: string | number; valueUsd?: string | number;
  pnlUsd?: string | number; claimable?: boolean; claimed?: boolean; payoutUsd?: string | number;
  market?: { title?: string }; event?: { metadata?: { title?: string } };
  eventMetadata?: { title?: string }; marketMetadata?: { title?: string }; contractsMicro?: string;
}
const usdMicro = (v: unknown) => (v == null || v === "" ? null : Number(v) / 1e6);

/** The connected wallet's Jupiter prediction positions, with a claim button for winners. */
export function SolanaPositions() {
  const me = useSolanaWallet();
  const [rows, setRows] = useState<Position[] | null>(null);
  const [err, setErr] = useState("");
  const [claiming, setClaiming] = useState("");
  const load = async () => {
    if (!me) return;
    try { const r = await api(`op=positions&owner=${me.address}`); setRows(r.data ?? r.positions ?? []); setErr(""); }
    catch (e) { setErr(String((e as Error).message ?? e)); }
  };
  useEffect(() => { setRows(null); load(); const t = setInterval(load, 20000); return () => clearInterval(t); }, [me?.address]);
  if (!me) return null;

  const pk = (p: Position) => p.pubkey ?? p.positionPubkey ?? "";
  const claim = async (p: Position) => {
    setClaiming(pk(p));
    try { const r = await api("op=claim", { owner: me.address, position: pk(p) }); await submit(me, r); await load(); }
    catch (e) { setErr(String((e as Error).message ?? e)); }
    setClaiming("");
  };

  return (
    <article className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b>Your Solana positions</b>
        <span className="venue v-jupiter">Jupiter</span>
      </div>
      <ConnectWallet />
      {err && <p className="err small">{err}</p>}
      {rows == null ? <p className="muted small">Loading…</p> : rows.length === 0 ? <p className="muted small">No positions yet. Tap a Jupiter price to buy one.</p> : (
        <div className="stack" style={{ gap: 8 }}>
          {rows.filter((p) => Number(p.contractsMicro ?? 1) > 0 || p.claimable).map((p) => {
            const ev = p.eventMetadata?.title ?? p.eventTitle ?? p.event?.metadata?.title;
            const mk = p.marketMetadata?.title ?? p.marketTitle ?? (typeof p.market === "object" ? p.market?.title : undefined);
            const title = ev && mk && mk !== ev ? `${ev} — ${mk}` : ev ?? mk ?? "Market";
            const cost = usdMicro(p.totalCostUsd), value = usdMicro(p.valueUsd), pnl = usdMicro(p.pnlUsd);
            return (
              <div key={pk(p)} className="row" style={{ justifyContent: "space-between", gap: 8, borderTop: "1px solid var(--line)", paddingTop: 8 }}>
                <div>
                  <b className="small">{p.isYes ? "YES" : "NO"}</b> <span className="small">{title}</span>
                  <p className="muted small" style={{ margin: 0 }}>
                    {p.contractsDecimal ?? p.contracts} contracts{cost != null ? ` · cost ${money(cost)}` : ""}{value != null ? ` · now ${money(value)}` : ""}{pnl != null ? ` · ${pnl >= 0 ? "+" : ""}${money(pnl)} P&L` : ""}
                    {p.claimed ? " · paid out" : ""}
                  </p>
                </div>
                {p.claimable && !p.claimed && (
                  <button className="btn small" disabled={claiming === pk(p)} onClick={() => claim(p)}>{claiming === pk(p) ? "Claiming…" : `Claim ${usdMicro(p.payoutUsd) != null ? money(usdMicro(p.payoutUsd)!) : ""}`}</button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}

interface Featured { eventId: string; title: string; search: string; yes: number; no: number; source: string }

/** Home page: live Jupiter markets you can buy on Solana, plus your wallet and positions. */
export function SolanaPanel({ onOpen }: { onOpen: (query: string) => void }) {
  const [rows, setRows] = useState<Featured[] | null>(null);
  const me = useSolanaWallet();
  useEffect(() => {
    const load = () => api("op=featured").then((r) => setRows(r.rows ?? [])).catch(() => setRows([]));
    load(); const t = setInterval(load, 60000); return () => clearInterval(t);
  }, []);
  return (
    <section className="card sol-panel">
      <h2>Buy on Solana <span className="venue v-jupiter">Jupiter</span></h2>
      <p className="muted small" style={{ marginTop: 0 }}>Polymarket and Kalshi markets, bought in USDC from your own Solana wallet in seconds. Tap one to compare it everywhere first.</p>
      {rows == null ? <p className="muted small">Loading live markets…</p> : rows.length === 0 ? <p className="muted small">Jupiter didn't answer; search any market above.</p> :
        rows.map((r) => (
          <button key={r.eventId} className="sol-row" onClick={() => onOpen(r.search)}>
            <span><b className="small">{r.title}</b><br /><span className="muted small">via {r.source}</span></span>
            <span className="px"><span style={{ color: "var(--yes)" }}>YES {cents(r.yes)}</span><br /><span style={{ color: "var(--no)" }}>NO {cents(r.no)}</span></span>
          </button>
        ))}
      <div style={{ borderTop: "1px solid var(--line)", paddingTop: 10, marginTop: 4 }}>
        <ConnectWallet />
      </div>
      {me && <SolanaPositions />}
    </section>
  );
}
