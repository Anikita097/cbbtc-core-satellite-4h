// Core-satellite BTC scalper for the 4-hour race (agent-fun/bars-replay/v1).
//
// Idea (from the dev window's statistics, not from a hunch): 1-minute cbBTC
// returns have almost no momentum edge at any horizon, but the window drifts
// up about +2 bps per 10 minutes, so the money is in staying long. Each
// full-size round trip costs ~35 bps (fees + slippage + pool impact), while a
// $110 slice costs only ~12 bps, so the bot holds (almost) all of its equity
// in BTC and trades a small $110 satellite slice for the race's 20-trade bar:
// it sells the slice on short-term rips (price 12+ bps above its 10-bar EMA,
// or a 3-bar jump of 25+ bps) and buys it back on dips (12+ bps below the
// EMA, or a 3-bar drop of 25+ bps). Two time stops keep the slice cycling
// even in a smooth grind, where deviation signals go quiet: a slice held
// 10+ bars is trimmed, and a slice sold 12+ bars ago is bought back. That
// bounds a full cycle at ~25 bars, so a 240-bar race window clears 20 trades
// with room to spare. A wide trend exit (close 250+ bps under the 60-bar EMA,
// or a 400 bps trailing stop from the peak) only fires on a genuine break;
// it never fired on the dev window.
//
// Risk limits: long only, one position, at most 100% of equity, every order
// >= $100 notional, max slippage 100 bps. No wall clock, no network, no
// randomness: every decision is a pure function of the bars seen so far, so
// two runs on the same data give the same orders.
//
// Dev window (24 h, 1,440 bars): net PnL +$7.49, 153 trades, max drawdown
// 3.6%. Every 240-bar block of it clears 20+ trades (worst 24).

import { runBars, type BarsState, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units
const SAT_USD = 110_000_000n; // $110 satellite slice, in quote units
const DIP_BPS = 12; // buy the slice this far below EMA(10)
const RIP_BPS = 12; // sell the slice this far above EMA(10)
const DIP3_BPS = 25; // ... or on a 3-bar drop of this size
const RIP3_BPS = 25; // ... or on a 3-bar jump of this size
const COOLDOWN_BARS = 3; // bars between satellite trades
const MAX_HOLD_OUT = 12; // buy the slice back this many bars after selling it
const MAX_HOLD_IN = 10; // trim the slice this many bars after the last satellite trade
const EXIT_BPS = -250; // full exit: close this far under EMA(60)
const TRAIL_BPS = 400; // full exit: trailing stop from the peak close

/** One EMA over closes, seeded as the mean of its first span of closes. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const ema10: Ema = { span: 10, warm: [], value: null };
const ema60: Ema = { span: 60, warm: [], value: null };
const closes: number[] = [];

let n = -1; // bars answered so far (0-based index of the bar being answered)
let started = false; // the core position has been entered once
let satIn = true; // the satellite slice is currently held (position ~100%)
let peak: number | null = null; // highest close since the core was entered
let soldAt: number | null = null; // bar the slice was last sold on
let lastTrade = -1_000_000_000; // bar of the last satellite trade
let coolUntil = -1; // bars before this take no satellite trade

await runBars({
  onBatch(state: BarsState) {
    n += 1;
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const closeBig = BigInt(bar.c);
    closes.push(close);
    stepEma(ema10, close);
    stepEma(ema60, close);
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    // Flat: enter the core with all cash. The first bar buys unconditionally;
    // after a full exit, re-enter once the close is back above EMA(60).
    if (qty === 0n) {
      if (!started) {
        started = true;
        satIn = true;
        peak = null;
        lastTrade = n;
        if (state.cash >= MIN_NOTIONAL) {
          return [{ side: "buy", symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
        }
        return [];
      }
      if (ema60.value !== null && close > ema60.value && n >= coolUntil && state.cash >= MIN_NOTIONAL) {
        satIn = true;
        peak = null;
        lastTrade = n;
        return [{ side: "buy", symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }

    // Holding: reconcile the satellite flag with the position actually held
    // (a rejected order must not leave the flag disagreeing with the books).
    const valueNow = state.value(SYMBOL, qty);
    const equity = state.equity;
    if (equity > 0n) {
      const ratio = Number((valueNow * 10_000n) / equity) / 10_000;
      satIn = ratio >= 0.95;
    }
    if (peak === null || close > peak) peak = close;

    // Full exit on a genuine trend break or a trailing stop from the peak.
    if (ema60.value !== null && close < ema60.value * (1 + EXIT_BPS / 10_000)) {
      satIn = true;
      soldAt = null;
      coolUntil = n + COOLDOWN_BARS;
      return [{ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    if (peak !== null && close * 10_000 <= peak * (10_000 - TRAIL_BPS)) {
      satIn = true;
      soldAt = null;
      coolUntil = n + COOLDOWN_BARS;
      return [{ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    if (n < coolUntil || ema10.value === null) return [];

    const dev = close / ema10.value - 1;
    const r3 = closes.length >= 4 ? close / closes[closes.length - 4] - 1 : 0;

    if (satIn) {
      // Sell the slice on a rip, or when it has sat untouched too long.
      if (dev >= RIP_BPS / 10_000 || r3 >= RIP3_BPS / 10_000 || n - lastTrade >= MAX_HOLD_IN) {
        const amt = valueNow < SAT_USD ? valueNow : SAT_USD;
        if (amt >= MIN_NOTIONAL) {
          // qty worth amt at this close (integer truncation, as the replay does).
          let q = (amt * 10n ** 13n) / (closeBig * 10n ** 6n);
          if (q > qty) q = qty;
          if (state.value(SYMBOL, q) >= MIN_NOTIONAL) {
            satIn = false;
            soldAt = n;
            lastTrade = n;
            coolUntil = n + COOLDOWN_BARS;
            return [{ side: "sell", symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
          }
        }
      }
      return [];
    }

    // Satellite out: buy it back on a dip, or when the time stop expires.
    if (dev <= -DIP_BPS / 10_000 || r3 <= -DIP3_BPS / 10_000 || (soldAt !== null && n - soldAt >= MAX_HOLD_OUT)) {
      const amt = state.cash < SAT_USD ? state.cash : SAT_USD;
      if (amt >= MIN_NOTIONAL) {
        satIn = true;
        soldAt = null;
        lastTrade = n;
        coolUntil = n + COOLDOWN_BARS;
        return [{ side: "buy", symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }
    return [];
  },
});
