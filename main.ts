// Momentum rotation bot for the tokenized-stocks 24h race (bars-replay/v1).
//
// Strategy, in one paragraph: every hour, rank the four assets by a blended
// trailing return (120-minute return plus half the 30-minute return), gated by
// an EMA20-above-EMA60 trend filter and a minimum 0.4% two-hour gain. Hold the
// single strongest asset at up to half of equity, entering in two tranches 30
// minutes apart (the second only while the signal still holds). Exit on a 2%
// loss from the entry close, or at an hourly check when the asset drops out of
// the top slot after a 60-minute minimum hold. Position size scales down as
// drawdown deepens, and a 10% drawdown flattens the book for two hours. Late
// in the window, if fewer than 24 trades have filled, small $15 rotations
// between the best-scoring non-core assets top the trade count up cheaply.
//
// Everything is deterministic: decisions depend only on bar closes, the
// account state the harness reports, and counters kept here. No clock, no
// randomness, no files.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LB = 120; // lookback bars for the main return
const EF = 20; // fast EMA span
const ES = 60; // slow EMA span
const W4 = 0.5; // weight of the quarter-lookback return
const MINR = 0.004; // minimum LB return to consider an asset at all
const WEIGHT = 0.5; // target weight of the held asset (the cap)
const REB = 60; // rebalance period in bars
const MINHOLD = 60; // minimum bars before a rotation exit
const STOP = 0.02; // hard stop from entry close
const DDMAX = 0.1; // drawdown that triggers a cooling-off flatten
const COOLBARS = 120;
const SPLITGAP = 30; // bars between entry tranches
const INS_START = 900; // trade-count insurance starts here
const INS_TARGET = 24; // trades to reach before the window ends
const INS_SIZE = 15; // USDC per insurance rotation
const SLIP = 10_000; // max_slippage_bps: wide open, like the house bots

const closes = new Map<string, number[]>();
const emaF = new Map<string, number>();
const emaS = new Map<string, number>();
const entryPx = new Map<string, number>();
const entryT = new Map<string, number>();
const pendT = new Map<string, number>();
let peakEq = 0;
let coolUntil = -1;
let insSym: string | null = null;
let filled = 0;
let seen = 0; // batches answered so far (warm-up included)

function price(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null) return null;
  const s = state.symbols.get(symbol);
  return Number(c) / 10 ** (s ? s.price_scale : 0);
}

function score(symbol: string, t: number): number {
  const c = closes.get(symbol);
  if (!c || t < LB || !(c[t - LB] > 0) || !(c[t] > 0)) return -1;
  const r = c[t] / c[t - LB] - 1;
  if (r < MINR) return -1;
  const r4 = c[t] / c[t - LB / 4] - 1;
  const trend = (emaF.get(symbol) ?? 0) > (emaS.get(symbol) ?? 0);
  return trend ? r + W4 * r4 : 0;
}

function usd(x: bigint): number {
  return Number(x) / 1e6;
}

function toUnits(usdc: number): bigint {
  return BigInt(Math.max(0, Math.floor(usdc * 1e6)));
}

await runBars({
  onBatch(state, batch) {
    const warm = state.warmupBars;
    const idx = seen; // history index of this batch
    seen++;
    const t = idx - warm; // tradable-window index (first tradable batch is 0)
    for (const f of batch.fills) if (f.status === 'filled') filled++;

    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      const arr = closes.get(symbol) ?? [];
      arr.push(p ?? arr[arr.length - 1] ?? 0);
      closes.set(symbol, arr);
      const kf = 2 / (EF + 1);
      const ks = 2 / (ES + 1);
      emaF.set(symbol, emaF.has(symbol) ? emaF.get(symbol)! + kf * (arr[idx] - emaF.get(symbol)!) : arr[idx]);
      emaS.set(symbol, emaS.has(symbol) ? emaS.get(symbol)! + ks * (arr[idx] - emaS.get(symbol)!) : arr[idx]);
    }
    if (state.warmingUp) return [];

    const eq = usd(state.equity);
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? 1 - eq / peakEq : 0;
    const orders: OrderInput[] = [];
    const held = (s: string) => state.positions.has(s);
    const sellAll = (s: string) => {
      const p = state.positions.get(s);
      if (p) orders.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: SLIP });
    };
    const forget = (s: string) => {
      entryPx.delete(s);
      entryT.delete(s);
      pendT.delete(s);
    };

    // Hard stops, checked every bar.
    for (const { symbol } of state.hello.symbols) {
      if (held(symbol) && entryPx.has(symbol)) {
        const c = closes.get(symbol)![idx];
        if (c / entryPx.get(symbol)! - 1 < -STOP) {
          sellAll(symbol);
          forget(symbol);
        }
      }
    }
    if (orders.length) return orders;

    // Second entry tranche, 30 bars after the first, while the signal holds.
    for (const [symbol, due] of [...pendT]) {
      if (t >= due) {
        if (held(symbol) && score(symbol, idx) > 0) {
          const posVal = usd(state.value(symbol, state.positions.get(symbol)!.qty));
          const amt = Math.min(WEIGHT * 0.5 * eq, usd(state.cash), 0.49 * eq - posVal);
          if (amt >= 5) orders.push({ side: 'buy', symbol, notional_quote_units: toUnits(amt), max_slippage_bps: SLIP });
        }
        pendT.delete(symbol);
      }
    }
    if (orders.length) return orders;

    // Trade-count insurance: small rotations late in the window.
    if (t >= INS_START && filled < INS_TARGET && t % 30 === 0) {
      const cands = state.hello.symbols.map((s) => s.symbol).filter((s) => !entryPx.has(s));
      let best: string | null = null;
      let bestSc = -Infinity;
      for (const s of cands) {
        const sc = score(s, idx);
        if (sc > bestSc) {
          bestSc = sc;
          best = s;
        }
      }
      if (insSym === null && best !== null && !held(best)) {
        const amt = Math.min(INS_SIZE, usd(state.cash));
        if (amt >= 5) {
          orders.push({ side: 'buy', symbol: best, notional_quote_units: toUnits(amt), max_slippage_bps: SLIP });
          insSym = best;
        }
      } else if (insSym !== null && held(insSym)) {
        sellAll(insSym);
        insSym = null;
      }
      if (orders.length) return orders;
    }

    // Hourly rotation.
    if (t < LB || t % REB !== 0) return [];
    if (dd > DDMAX) coolUntil = t + COOLBARS;
    if (t < coolUntil) {
      for (const { symbol } of state.hello.symbols) {
        if (held(symbol) && entryPx.has(symbol)) {
          sellAll(symbol);
          forget(symbol);
        }
      }
      return orders;
    }
    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .sort((a, b) => score(b, idx) - score(a, idx));
    const want = ranked.filter((s) => score(s, idx) > 0).slice(0, 1);
    for (const { symbol } of state.hello.symbols) {
      if (held(symbol) && entryPx.has(symbol) && !want.includes(symbol) && t - (entryT.get(symbol) ?? -999) >= MINHOLD) {
        sellAll(symbol);
        forget(symbol);
      }
    }
    const scale = dd < 0.03 ? 1 : dd < 0.06 ? 0.6 : 0.3;
    let cash = usd(state.cash);
    for (const symbol of want) {
      if (!held(symbol)) {
        const amt = Math.min(WEIGHT * 0.5 * eq * scale, cash, 0.49 * eq);
        if (amt >= 5) {
          orders.push({ side: 'buy', symbol, notional_quote_units: toUnits(amt), max_slippage_bps: SLIP });
          cash -= amt;
          entryPx.set(symbol, closes.get(symbol)![idx]);
          entryT.set(symbol, t);
          pendT.set(symbol, t + SPLITGAP);
        }
      }
    }
    return orders;
  },
});
