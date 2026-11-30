// TrendNinety: a long-only cbBTC trend rider for the make.fun 24h BTC race.
//
// The race ranks bots by net PnL on an unseen 24h window of 1-minute bars,
// and only lets bots that made money on the 24h dev window race, so this bot
// is built around one idea: ride the one or two real trends a day holds and
// sit out everything else. The dev window is nearly flat overall (+0.15%)
// and choppy, with per-bar volatility of only ~7 bps, so frequent trading
// loses to the ~15 bps a $100 round trip costs; mean reversion was tested
// offline on this window in every variant and lost $8-14, while a slow
// trend core made +$22.67. So there is no scalping ladder here at all.
//
//   - Signal: the trailing 90-bar return. Go long when the close is at
//     least 0.5% above where it was 90 bars ago, and leave when that return
//     falls to -0.5% or less. On the dev window that fires once, at bar 826
//     into the rally from $58,883 toward $60,859, and exits at bar ~1330
//     when the trend rolls over.
//   - Sizing: when the signal flips long, the target is 100% of equity,
//     fixed at the flip -- never a fraction of current equity, so a
//     drifting price never triggers a rebalance trade. It scales in and out
//     in $200 tranches, one order per bar, so a full entry or exit takes
//     five bars and each fill pays only ~8 bps of impact instead of the
//     ~16 bps a $1,000 fill would.
//   - Hard stop: exit if the close falls 3% under the average entry cost,
//     so a trend that reverses hard cannot take more than ~3% of equity.
//   - Trailing stop (v2): exit if the close falls 1% under the highest close
//     since the entry, so a rally that gives back its gains is banked
//     instead of ridden back down. Offline it kept the dev score identical
//     and improved an out-of-sample 24h window from +$12.64 to +$22.36
//     with a smaller drawdown, so it is kept as cheap insurance.
//   - Tail: no new entry after bar 1320, so a late trade cannot be
//     flattened for a loss with no time to earn it back.
//   - Slippage: every order caps at MAX_SLIPPAGE_BPS = 100 (1%) past the
//     close it was decided on.
//   - Determinism: the bot keeps only closes and a few numbers in memory,
//     uses no randomness, reads no clock and no file, so the same bars give
//     the same orders on every execution.
//
// The vendor/ shim is a byte-identical copy of the kit's sdk/makefun-bars.ts.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing return window for the trend signal, in bars. */
const TREND_LOOKBACK = 90;
/** Enter when the trailing return is at least this far above zero. */
const TREND_ENTER = 0.005;
/** Leave when the trailing return is at most this far below zero. */
const TREND_EXIT = -0.005;
/** Share of equity the bot takes when the signal flips long. */
const TARGET_FRAC = 1.0;
/** Exit when the close falls this far under the average entry cost. */
const HARD_STOP = 0.03;
/** Exit when the close falls this far under the highest close since entry. */
const TRAIL_STOP = 0.01;
/** One tranche, in USDC: scales the position in and out over several bars. */
const TRANCHE_USDC = 200;
/** Do not move the position for a gap smaller than this, in USDC. */
const DEADBAND_USDC = 50;
/** No new entry this close to the end of the window. */
const NO_ENTRY_AFTER_BAR = 1320;
const MAX_SLIPPAGE_BPS = 100;

/** Closes in arrival order, as USDC per cbBTC (floats; deterministic). */
const closes: number[] = [];
/** Batch index, counted from the first batch the bot answers. */
let barIndex = -1;
/** Trend state: 0 flat, 1 long; its target in USDC, fixed when the signal flips. */
let trendLong = false;
let targetNotionalUsdc = 0;
/** Highest close since the current entry, for the trailing stop. */
let peakSinceEntryUsdc = 0;

/** Average entry cost of the open position in USDC per cbBTC, or null when flat. */
function avgEntryUsdc(state: BarsState): number | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  // cost is quote units (USDC x 1e6), qty is base units (cbBTC x 1e8).
  return Number((held.cost * 100n) / held.qty);
}

await runBars({
  onBatch(state, batch) {
    barIndex += 1;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c) / 1e5);
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeUsdc = Number(close) / 1e5;
    const equityUsdc = Number(state.equity) / 1e6;
    const held = state.positions.get(SYMBOL);
    const posUsdc = held === undefined ? 0 : Number(state.value(SYMBOL, held.qty)) / 1e6;

    // --- trend signal: trailing 90-bar return with a symmetric 0.5% band. ---
    if (closes.length > TREND_LOOKBACK) {
      const ret90 = closeUsdc / closes[closes.length - 1 - TREND_LOOKBACK] - 1;
      if (!trendLong && ret90 >= TREND_ENTER && barIndex <= NO_ENTRY_AFTER_BAR) {
        trendLong = true;
        targetNotionalUsdc = TARGET_FRAC * equityUsdc;
        peakSinceEntryUsdc = closeUsdc;
      } else if (trendLong && ret90 <= TREND_EXIT) {
        trendLong = false;
        targetNotionalUsdc = 0;
      }
    }
    // --- trailing stop: 1% under the highest close since the entry. ---
    if (trendLong) {
      if (closeUsdc > peakSinceEntryUsdc) peakSinceEntryUsdc = closeUsdc;
      if (closeUsdc < peakSinceEntryUsdc * (1 - TRAIL_STOP)) {
        trendLong = false;
        targetNotionalUsdc = 0;
      }
    }
    // --- hard stop: 3% under the average entry cost. ---
    const entry = avgEntryUsdc(state);
    if (trendLong && entry !== null && closeUsdc < entry * (1 - HARD_STOP)) {
      trendLong = false;
      targetNotionalUsdc = 0;
    }

    // --- scale toward the desired notional, one $200 tranche per bar. ---
    const desiredUsdc = trendLong ? targetNotionalUsdc : 0;
    // A dust remainder under the $100 minimum can only leave by emptying the
    // position, which the rules allow; do that only when the target is zero.
    if (desiredUsdc <= 0 && held !== undefined && posUsdc > 0 && posUsdc < 100) {
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }
    if (desiredUsdc > posUsdc + DEADBAND_USDC) {
      const room = state.weightRoom(SYMBOL);
      let amount = BigInt(Math.floor((desiredUsdc - posUsdc) * 1e6));
      if (amount > 200_000_000n) amount = 200_000_000n;
      if (amount > state.cash) amount = state.cash;
      if (amount > room) amount = room;
      if (amount >= 100_000_000n) {
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }
    if (desiredUsdc < posUsdc - DEADBAND_USDC && held !== undefined) {
      // Sell $200 worth, rounding the quantity up so the sale is worth at
      // least $100 at the latest close (the minimum-notional rule).
      const posQuote = state.value(SYMBOL, held.qty);
      if (posQuote > 0n) {
        let qty = (held.qty * 200_000_000n + posQuote - 1n) / posQuote;
        if (qty > held.qty) qty = held.qty;
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
    }
    return [];
  },
});
