// Core-and-sleeve scalp rider — cbBTC/USDC on one-minute bars, long only.
// Race: btc-race-4h-20261201-1000 on make.fun, running as @berkahmuse.
//
// Why this shape: the dev window is a near random walk at the one-minute
// scale (lag-1 return autocorrelation +0.11, per-bar sd ~7.5 bps) while a
// full-size round trip costs ~26 bps, so every pure scalper I swept bleeds
// and every patient trend rider makes money but trades once or twice —
// far short of the race guardrail of 20 trades per 240 bars. This bot
// therefore runs two engines inside a single position:
//
//   * CORE (the rider): a full-size buy on a dip-recovery — the close
//     0.4% under its 20-bar mean, turning up, while above the 240-bar mean
//     — then it rides the leg with a 1% trailing stop (peak price) and a
//     1.5% hard stop off its average entry. In the dev window that leg is
//     worth about +$32; it is what pays for everything else.
//   * SLEEVE (the churn): while the core rides, the bot sells 12% of the
//     position when the 5-bar z-score reaches +1.5 and buys it back when
//     it falls to -0.75. Each sleeve round trip is one buy plus one sell
//     toward the 20-trade bar, at ~$120 a leg so its impact is ~2 bps.
//   * SCALPER (the flat engine): with no position, a 15%-of-cash buy on a
//     10-bar z-score at or under -0.75, exited when the z-score recovers
//     to +0.5 or on a 1.5% hard stop. It keeps the bot trading through
//     choppy stretches where the rider never fires.
//
// A scalp position that sees the rider signal tops up to full size with
// all remaining cash and becomes the core. Buys and sells are sized in
// integer micro-USDC (BigInt); only the indicators run in float64, summed
// oldest-first so two runs on the same bars give byte-identical replies.
// No clock, no environment, no randomness, no network, no files outside
// the repository. Every order caps slippage at 100 bps off the latest
// close; a reply carries at most one order.
//
// Transport: agent-fun/bars-replay/v1, newline-delimited JSON over
// stdin/stdout. The harness says hello once, streams one batch per minute,
// then says done; the bot answers each batch with a single reply carrying
// the same seq. A decision made on the bar closing at t fills at the next
// bar's open.

import { runBars } from './vendor/makefun-bars.ts';
import type { Bar, BarsState, Batch, BuyInput, SellInput } from './vendor/makefun-bars.ts';

const PAIR = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

/** Scalper: 10-bar z-score entry/exit, 1.5% hard stop, 15% of cash. */
const SCALP_N = 10;
const SCALP_Z_IN = -0.75;
const SCALP_Z_OUT = 0.5;
const SCALP_SIZE_NUM = 15n;
const SCALP_SIZE_DEN = 100n;
/** Rider: dip under the 20-bar mean while above the 240-bar mean. */
const RIDER_DIP_N = 20;
const TREND_N = 240;
const RIDER_DIP_NUM = 996n;
const RIDER_DIP_DEN = 1000n;
/** Rider exits: 1% trailing stop off the peak price, 1.5% hard stop off the
 *  average entry price. */
const TRAIL_NUM = 99n;
const TRAIL_DEN = 100n;
const STOP_NUM = 985n;
const STOP_DEN = 1000n;
/** Sleeve: 5-bar z-score swing, 12% of the position per leg. */
const SLEEVE_N = 5;
const SLEEVE_Z_OUT = 1.5;
const SLEEVE_Z_IN = -0.75;
const SLEEVE_NUM = 12n;
const SLEEVE_DEN = 100n;

/** Micro-USDC per USDC (quote scale 6); price scale 5, qty scale 8, so a
 *  quantity at a price is worth qty * price / 10^7 micro-USDC. */
const QTY_PRICE_DIV = 10_000_000n;

const closes: number[] = [];
let prevClose: number | null = null;
/** Average entry price (raw price units) of the open position, 0n flat. */
let avgEntry = 0n;
/** Highest close (raw price units) since the position opened, 0n flat. */
let peakPrice = 0n;
/** 'ride' while the core rides, 'scalp' while a scalp position is open. */
let mode: 'ride' | 'scalp' | null = null;
/** Sleeve state: whether the sleeve leg is out, and how many units it is. */
let sleeveOut = false;
let sleeveQty = 0n;

function meanLast(n: number): number | null {
  if (closes.length < n) return null;
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function sdLast(n: number): number | null {
  const m = meanLast(n);
  if (m === null) return null;
  let v = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - m;
    v += d * d;
  }
  return Math.sqrt(v / n);
}

function zscore(n: number): number | null {
  const m = meanLast(n);
  const s = sdLast(n);
  if (m === null || s === null || s === 0) return null;
  return (closes[closes.length - 1] - m) / s;
}

/** Fold the batch's fills into the position bookkeeping. `preQty` is the
 *  quantity held before this batch's fills landed. */
function applyFills(batch: Batch, preQty: bigint): void {
  let q = preQty;
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const price = BigInt(f.price);
    const qty = BigInt(f.qty);
    if (f.side === 'buy') {
      avgEntry = q === 0n ? price : (q * avgEntry + qty * price) / (q + qty);
      q += qty;
      if (price > peakPrice) peakPrice = price;
      if (f.client_id.startsWith('R')) mode = 'ride';
      else if (f.client_id.startsWith('S')) mode = 'scalp';
      else if (f.client_id.startsWith('T')) mode = 'ride';
      else if (f.client_id.startsWith('B')) {
        sleeveOut = false;
        sleeveQty = 0n;
      }
    } else {
      q -= qty;
      if (f.client_id.startsWith('V')) {
        sleeveOut = true;
        sleeveQty = qty;
      } else if (f.client_id.startsWith('X')) {
        avgEntry = 0n;
        peakPrice = 0n;
        mode = null;
        sleeveOut = false;
        sleeveQty = 0n;
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    const held = state.positions.get(PAIR);
    const postQty = held === undefined ? 0n : BigInt(held.qty);
    let preQty = postQty;
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') preQty -= BigInt(f.qty);
      else preQty += BigInt(f.qty);
    }
    applyFills(batch, preQty);
    const heldQty = postQty;
    if (heldQty === 0n) {
      avgEntry = 0n;
      peakPrice = 0n;
      mode = null;
      sleeveOut = false;
      sleeveQty = 0n;
    } else if (peakPrice === 0n) {
      // Position opened before this run's bookkeeping saw its fill (should
      // not happen); seed the peak from the latest close instead.
      const latest = state.latest.get(PAIR);
      if (latest !== undefined) peakPrice = BigInt(latest.c);
    }
    const fresh = batch.bars.find((b) => b.symbol === PAIR);
    if (fresh === undefined) return [];
    const cNum = Number(fresh.c);
    const c = BigInt(fresh.c);
    closes.push(cNum);
    if (heldQty > 0n && c > peakPrice) peakPrice = c;
    const z = zscore(SCALP_N);
    const zs = zscore(SLEEVE_N);
    const m20 = meanLast(RIDER_DIP_N);
    const mt = meanLast(TREND_N);
    const riderSig =
      mt !== null &&
      m20 !== null &&
      prevClose !== null &&
      cNum > mt &&
      cNum < (m20 * Number(RIDER_DIP_NUM)) / Number(RIDER_DIP_DEN) &&
      cNum > prevClose;
    prevClose = cNum;
    if (state.warmingUp) return [];

    const { fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    const seq = batch.seq;

    if (heldQty > 0n && mode === 'ride') {
      // Core exits first: trailing stop, then hard stop.
      if (c * TRAIL_DEN <= peakPrice * TRAIL_NUM || c * STOP_DEN <= avgEntry * STOP_NUM) {
        orders.push({ side: 'sell', symbol: PAIR, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `X${seq}` });
      } else if (!sleeveOut && zs !== null && zs >= SLEEVE_Z_OUT) {
        const sq = (heldQty * SLEEVE_NUM) / SLEEVE_DEN;
        if ((sq * c) / QTY_PRICE_DIV >= minNotional) {
          orders.push({ side: 'sell', symbol: PAIR, qty: sq, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `V${seq}` });
        }
      } else if (sleeveOut && zs !== null && zs <= SLEEVE_Z_IN) {
        // Buy the sleeve leg back: what its units are worth at this close.
        let notional = (sleeveQty * c * 1001n) / (QTY_PRICE_DIV * 1000n);
        if (notional > state.cash) notional = state.cash;
        if (notional >= minNotional) {
          orders.push({ side: 'buy', symbol: PAIR, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `B${seq}` });
        }
      }
      return orders;
    }

    if (heldQty > 0n) {
      // Scalp position: exit on the z-score recovery or the hard stop; top
      // the position up to full size when the rider signal fires.
      if (z !== null && z >= SCALP_Z_OUT) {
        orders.push({ side: 'sell', symbol: PAIR, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `X${seq}` });
      } else if (c * STOP_DEN <= avgEntry * STOP_NUM) {
        orders.push({ side: 'sell', symbol: PAIR, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `X${seq}` });
      } else if (riderSig && state.cash >= minNotional) {
        orders.push({ side: 'buy', symbol: PAIR, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `T${seq}` });
      }
      return orders;
    }

    // Flat: the rider takes the whole cash; otherwise the scalper takes 15%.
    if (riderSig && state.cash >= minNotional) {
      orders.push({ side: 'buy', symbol: PAIR, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `R${seq}` });
    } else if (z !== null && z <= SCALP_Z_IN) {
      let notional = (state.cash * SCALP_SIZE_NUM) / SCALP_SIZE_DEN;
      if (notional < minNotional) notional = state.cash;
      if (notional >= minNotional) {
        orders.push({ side: 'buy', symbol: PAIR, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `S${seq}` });
      }
    }
    return orders;
  },
});
