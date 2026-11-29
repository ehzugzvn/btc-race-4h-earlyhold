// EARLY HOLD — btc-race-4h-20261129-1500 (V2)
// High-beta variant: buy early and hold through the window, with a 2.5%
// trailing-stop emergency brake. Before the core entry fires, it scalps
// one-bar dips of at least 4 bps for quick +6 bps / +12 bps exits. Once the
// core is +1% up it sells half (partial exit), and the freed cash keeps
// scalping dips on top of the open core position until the trail brakes.
// All math is integer (bigint) on raw closes at price_scale 5, so two runs
// on the same bars produce byte-identical orders. No clock, no randomness,
// no environment reads: every decision comes from bars + hello.seed.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 200;
const LEG_NOTIONAL = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const CORE_LEGS = 10;
const MIN_NOTIONAL = 100_000_000n; // $100; a sell below this must empty the position

// Thresholds, all in basis points (integer math on raw closes).
const CORE_LOOKBACK = 60; // bars for the core-entry return
const CORE_MIN_RETURN_BPS = -20n; // enter core when 60-bar return > -20 bps
const CORE_TRAIL_NUM = 975n; // trailing stop: close < peak * 975 / 1000
const CORE_TRAIL_DEN = 1000n;
const DIP_ENTRY_BPS = -4n; // buy a dip when 1-bar return < -4 bps
const DIP_EXIT_BPS = 6n; // exit a dip when 1-bar return > +6 bps
const DIP_TP_NUM = 10012n; // take profit: close >= dipEntry * 1.0012
const DIP_TP_DEN = 10000n;
const DIP_SL_NUM = 9980n; // stop loss: close <= dipEntry * 0.9980
const DIP_SL_DEN = 10000n;
const DIP_MAX_HELD = 6; // bars
const DIP_COOLDOWN = 3; // bars after a dip exit before the next core entry

type Mode = 'FLAT' | 'CORE' | 'DIP';

interface BotState {
  closes: bigint[];
  mode: Mode;
  peak: bigint;
  held: number;
  cooldown: number;
  done: boolean;
  dipEntry: bigint;
  partialDone: boolean; // +1% partial exit already taken on the core position
  inCore: boolean; // a core position is open (stays true through dip scalps)
  entryAvg: bigint; // close at the core entry batch (+1% partial reference)
  preDipQty: bigint; // core remainder qty when a dip was bought on top of it
}

const s: BotState = {
  closes: [],
  mode: 'FLAT',
  peak: 0n,
  held: 0,
  cooldown: 0,
  done: false,
  dipEntry: 0n,
  partialDone: false,
  inCore: false,
  entryAvg: 0n,
  preDipQty: 0n,
};

/** Return in bps of `now` vs `then`, truncated toward zero (bigint division). */
function returnBps(now: bigint, then: bigint): bigint {
  if (then === 0n) return 0n;
  return ((now - then) * 10_000n) / then;
}

/** Value in quote units of `qty` asset units at `price` (latest close). */
function legValue(state: BarsState, qty: bigint, price: bigint): bigint {
  return state.value(SYMBOL, qty, price);
}

/** Split `totalQty` into `n` sell legs; the remainder rides on the last leg. */
function splitQty(totalQty: bigint, n: number): bigint[] {
  const base = totalQty / BigInt(n);
  const legs: bigint[] = [];
  for (let i = 0; i < n; i++) legs.push(base);
  legs[n - 1] += totalQty - base * BigInt(n);
  return legs;
}

/** Core entry: buy 100% of cash in $100 legs (fewer legs when cash < $1000). */
function coreBuyOrders(state: BarsState): OrderInput[] {
  const cash = state.cash;
  let legs = CORE_LEGS;
  if (cash < LEG_NOTIONAL * BigInt(CORE_LEGS)) {
    legs = Number(cash / LEG_NOTIONAL);
    if (legs < 1) return [];
  }
  const orders: OrderInput[] = [];
  for (let i = 0; i < legs; i++) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Sell `totalQty` in `n` legs; legs worth < $100 merge into the final leg. */
function sellOrders(state: BarsState, totalQty: bigint, n: number, price: bigint): OrderInput[] {
  if (totalQty <= 0n) return [];
  const legs = splitQty(totalQty, n);
  const orders: OrderInput[] = [];
  let carry = 0n;
  for (let i = 0; i < legs.length; i++) {
    const qty = legs[i] + carry;
    carry = 0n;
    const isLast = i === legs.length - 1;
    if (!isLast && qty > 0n && legValue(state, qty, price) < MIN_NOTIONAL) {
      carry = qty; // too small to sell alone: fold it into the final leg
      continue;
    }
    if (qty > 0n) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (carry > 0n) {
    // Everything folded away (tiny position): one final leg empties it.
    orders.push({ side: 'sell', symbol: SYMBOL, qty: carry, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : null;
    s.closes.push(close);
    if (s.closes.length > 61) s.closes.shift(); // keep 60-bar lookback + current
    if (s.cooldown > 0) s.cooldown--;

    const oneBar = prev === null ? 0n : returnBps(close, prev);

    // --- CORE: hold, track the peak, brake on a 2.5% trailing drawdown ---
    if (s.mode === 'CORE') {
      const qty = positionQty(state);
      if (qty === 0n) {
        // Entry fills never landed: fall back to FLAT and allow a fresh entry.
        s.mode = 'FLAT';
        s.inCore = false;
        s.held = 0;
      } else {
        s.held++;
        if (close > s.peak) s.peak = close;
        if (close * CORE_TRAIL_DEN < s.peak * CORE_TRAIL_NUM) {
          // Core exit: sell everything in N legs, N = min(10, value / $100).
          const value = legValue(state, qty, close);
          let legs = Number(value / LEG_NOTIONAL);
          if (legs > 10) legs = 10;
          if (legs < 1) legs = 1;
          const orders = sellOrders(state, qty, legs, close);
          s.mode = 'FLAT';
          s.inCore = false;
          s.done = true; // latch: no re-entry after the core exit
          s.held = 0;
          return orders;
        }
        // Partial exit: at +1% over the core entry, sell half the position
        // in up to 5 legs of qty/10; fewer legs when half is worth < $500
        // so every leg stays >= $100 (half < $100: skip this bar).
        if (!s.partialDone && s.entryAvg > 0n && close * 1000n >= s.entryAvg * 1010n) {
          const halfQty = qty / 2n;
          const halfValue = legValue(state, halfQty, close);
          if (halfQty > 0n && halfValue >= LEG_NOTIONAL) {
            let legs = Number(halfValue / LEG_NOTIONAL);
            if (legs > 5) legs = 5;
            if (legs < 1) legs = 1;
            const orders = sellOrders(state, halfQty, legs, close);
            s.partialDone = true;
            return orders;
          }
        }
        // Baseline dip scalp on top of the open core position, funded by
        // the cash the partial exit freed (only after the partial exit).
        if (s.partialDone && prev !== null && oneBar < DIP_ENTRY_BPS && state.cash >= LEG_NOTIONAL) {
          const orders: OrderInput[] = [
            { side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS },
          ];
          s.mode = 'DIP';
          s.held = 0;
          s.dipEntry = close;
          s.preDipQty = qty;
          return orders;
        }
        return [];
      }
    }

    // --- DIP: hold a scalp, exit on bounce / target / stop / time ---
    if (s.mode === 'DIP') {
      const qty = positionQty(state);
      if (qty === 0n) {
        s.mode = 'FLAT';
        s.inCore = false;
        s.held = 0;
        s.cooldown = DIP_COOLDOWN;
      } else {
        s.held++;
        const bounce = oneBar > DIP_EXIT_BPS;
        const target = close * DIP_TP_DEN >= s.dipEntry * DIP_TP_NUM;
        const stop = close * DIP_SL_DEN <= s.dipEntry * DIP_SL_NUM;
        const timedOut = s.held >= DIP_MAX_HELD;
        if (bounce || target || stop || timedOut) {
          // When the dip was bought on top of an open core position, sell
          // only the dip quantity and return to CORE; otherwise sell all.
          let sellQty = s.inCore ? qty - s.preDipQty : qty;
          if (s.inCore && sellQty > 0n && sellQty < qty && legValue(state, sellQty, close) < LEG_NOTIONAL) {
            // A non-emptying sell must be worth >= $100: top the dip leg up
            // from the core remainder (shortfall is at most a few cents).
            while (sellQty < qty && legValue(state, sellQty, close) < LEG_NOTIONAL) sellQty++;
          }
          const orders = sellQty > 0n ? sellOrders(state, sellQty, 1, close) : [];
          s.mode = s.inCore ? 'CORE' : 'FLAT';
          s.held = 0;
          s.cooldown = DIP_COOLDOWN;
          return orders;
        }
        return [];
      }
    }

    // --- FLAT: core entry first, then the dip scalp (only while not done) ---
    if (s.mode === 'FLAT' && !s.done) {
      if (s.closes.length >= CORE_LOOKBACK + 1 && s.cooldown === 0) {
        const sixtyAgo = s.closes[s.closes.length - (CORE_LOOKBACK + 1)];
        if (returnBps(close, sixtyAgo) > CORE_MIN_RETURN_BPS) {
          const orders = coreBuyOrders(state);
          if (orders.length > 0) {
            s.mode = 'CORE';
            s.peak = close;
            s.held = 0;
            s.entryAvg = close;
            s.inCore = true;
            s.partialDone = false;
            return orders;
          }
        }
      }
      if (prev !== null && oneBar < DIP_ENTRY_BPS && state.cash >= LEG_NOTIONAL) {
        const orders: OrderInput[] = [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: LEG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS },
        ];
        s.mode = 'DIP';
        s.held = 0;
        s.dipEntry = close;
        s.preDipQty = 0n;
        return orders;
      }
    }
    return [];
  },
});
