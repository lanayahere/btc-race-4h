// Dip-and-Grind: a BTC scalping bot for the 4-hour bars-replay race.
//
// One asset, CBBTC, 1-minute bars, orders fill at the next bar's open. Two
// layers share a single long position:
//   * CORE (base $800): a slow swing. It buys when the 60-bar return is an
//     extreme dip (<= -120 bps) or a strong uptrend (>= +50 bps), then holds
//     with a wide trailing stop (150 / 100 bps) and a 480-bar max hold, so it
//     rides a crash recovery or a post-jump grind to the end of the window
//     instead of being chopped up by 1-minute noise. A dip exit starts a
//     120-bar cooldown so the bot never re-buys the same falling knife.
//   * SATELLITE ($100): a 1-bar momentum scalp that trades around the core.
//     It buys on a 1-bar rise of >= +1 bp and exits on +10 / -8 bps or after
//     8 bars. It only fires while the bot is behind a rolling pace of 24
//     trades per 240 bars, which is what keeps the entry above the race's
//     20-trade guardrail in every 4-hour stretch, quiet or volatile.
// The core never blocks the satellite: the satellite is a $100 add-on to the
// same single position, so the trade count keeps flowing during long holds.
// All money math is integer (bigint, micro-USDC and price-scale units), no
// clock, no randomness, no environment: the same bars always give the same
// orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- sizes (quote units: 1 USDC = 1_000_000) ---
const CORE_SIZE = 800_000_000n; // $800 base position
const SAT_SIZE = 100_000_000n; // $100 satellite scalp
const SAT_CAP = 950_000_000n; // never let core + satellite pass $950

// --- core: 60-bar log-return thresholds, in bps (integer linear approx) ---
const TREND_BPS = 50n; // buy the uptrend
const DIP_BPS = -120n; // buy the extreme dip
const CORE_TRAIL = 100n; // trend trailing stop, bps from the peak close
const DIP_TRAIL = 150n; // dip trailing stop, bps from the peak close
const CORE_MAX_HOLD = 480; // bars
const DIP_COOLDOWN = 120; // bars after a dip exit before another dip buy

// --- satellite: 1-bar momentum scalp ---
const SAT_X = 1n; // 1-bar return >= +1 bp to enter
const SAT_TP = 10n; // take profit, bps from the fill price
const SAT_SL = -8n; // stop loss, bps from the fill price
const SAT_HOLD = 8; // max bars held
const PACE_TARGET = 24; // target filled trades in the last 240 bars
const PACE_WINDOW = 240; // bars

const MAX_SLIP = 300; // max_slippage_bps on every order

// bps(a, b): the move from b to a in basis points, integer, truncated.
function bps(a: bigint, b: bigint): bigint {
  return ((a - b) * 10000n) / b;
}

interface CorePos {
  mode: 'T' | 'D';
  entryPrice: bigint;
  entrySeq: number;
  peak: bigint;
}

interface SatPos {
  entryPrice: bigint;
  entrySeq: number;
  qty: bigint;
}

type PendingKind = 'coreBuy' | 'satBuy' | 'satSell' | 'coreSell';

// A fill's decided_bar / fill_bar are bar TIMES (ms), not batch numbers, so
// bar counting here always uses state.seq: the pending entry records the
// decision seq, and a fill is stamped with the seq of the batch that reports
// it (the bar whose open it filled at).
let closes: bigint[] = [];
let tradeBars: number[] = [];
let core: CorePos | null = null;
let sat: SatPos | null = null;
let dipCoolUntil = -1;
const pending = new Map<string, { kind: PendingKind; mode?: 'T' | 'D'; seq: number }>();
let nextId = 1;

function newId(): string {
  return `o${nextId++}`;
}

function hasPending(kind: PendingKind): boolean {
  for (const p of pending.values()) if (p.kind === kind) return true;
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Settle the previous batch's orders: only a confirmed fill creates or
    // clears a logical position, so a rejection can never desync us.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (!p) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      tradeBars.push(p.seq);
      if (p.kind === 'coreBuy') {
        const price = BigInt(f.price);
        core = { mode: p.mode ?? 'T', entryPrice: price, entrySeq: state.seq, peak: price };
      } else if (p.kind === 'satBuy') {
        sat = { entryPrice: BigInt(f.price), entrySeq: state.seq, qty: BigInt(f.qty) };
      } else if (p.kind === 'satSell') {
        sat = null;
      } else if (p.kind === 'coreSell') {
        if (core !== null && core.mode === 'D') dipCoolUntil = state.seq + DIP_COOLDOWN;
        core = null;
        sat = null;
      }
    }

    // Safety net: no real position and nothing in flight means no logic.
    const pos = state.positions.get(SYMBOL);
    const posQty = pos === undefined ? 0n : pos.qty;
    if (posQty === 0n && pending.size === 0) {
      core = null;
      sat = null;
    }

    // Record this bar's close only when the symbol actually printed one.
    const close = state.close(SYMBOL);
    const hasBar = batch.bars.some((b) => b.symbol === SYMBOL);
    if (hasBar && close !== null) {
      closes.push(close);
      if (closes.length > 200) closes.shift();
    }
    if (state.warmingUp || close === null || closes.length === 0) return [];

    const orders: OrderInput[] = [];
    const seq = state.seq;
    const n = closes.length;
    const cur = closes[n - 1];
    if (core !== null && cur > core.peak) core.peak = cur;

    // Core signal: 60-bar return, trend up or extreme dip down.
    let coreSig: 'T' | 'D' | null = null;
    if (n >= 61) {
      const r60 = bps(cur, closes[n - 61]);
      if (r60 >= TREND_BPS) coreSig = 'T';
      else if (r60 <= DIP_BPS && seq >= dipCoolUntil) coreSig = 'D';
    }

    // Core entry: one $800 base position.
    if (core === null && !hasPending('coreBuy') && coreSig !== null && state.cash >= CORE_SIZE) {
      const id = newId();
      pending.set(id, { kind: 'coreBuy', mode: coreSig, seq });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_SIZE, max_slippage_bps: MAX_SLIP, client_id: id });
    }

    // Core exit: trailing stop or max hold sells the whole position.
    let coreSelling = false;
    if (core !== null && posQty > 0n) {
      const trail = core.mode === 'T' ? CORE_TRAIL : DIP_TRAIL;
      const held = seq - core.entrySeq;
      if (held >= CORE_MAX_HOLD || bps(cur, core.peak) <= -trail) {
        const id = newId();
        pending.set(id, { kind: 'coreSell', mode: core.mode, seq });
        orders.push({ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: MAX_SLIP, client_id: id });
        coreSelling = true;
      }
    }

    // Satellite entry: $100 on a 1-bar uptick, only while behind pace.
    const recent = tradeBars.filter((b) => b > seq - PACE_WINDOW).length;
    const posValue = state.value(SYMBOL, posQty);
    if (
      sat === null &&
      !hasPending('satBuy') &&
      !coreSelling &&
      recent < PACE_TARGET &&
      n >= 2 &&
      bps(cur, closes[n - 2]) >= SAT_X &&
      state.cash >= SAT_SIZE &&
      posValue + SAT_SIZE <= SAT_CAP
    ) {
      const id = newId();
      pending.set(id, { kind: 'satBuy', seq });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SAT_SIZE, max_slippage_bps: MAX_SLIP, client_id: id });
    }

    // Satellite exit: take profit, stop loss or max hold. Sell exactly the
    // satellite's quantity, topped up only enough to clear the $100 minimum
    // notional at the latest close when the price has fallen.
    if (sat !== null && posQty > 0n && !coreSelling) {
      const held = seq - sat.entrySeq;
      const r = bps(cur, sat.entryPrice);
      if (held >= SAT_HOLD || r >= SAT_TP || r <= SAT_SL) {
        const qtyFor100 = (100_000_000n * 10n ** 13n) / (cur * 10n ** 6n) + 1n;
        let qty = sat.qty > qtyFor100 ? sat.qty : qtyFor100;
        if (qty > posQty) qty = posQty;
        if (qty > 0n) {
          const id = newId();
          pending.set(id, { kind: 'satSell', seq });
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP, client_id: id });
        }
      }
    }

    return orders;
  },
});
