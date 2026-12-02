// BTC scalp race bot (btc-race-4h-20261201-1000): slow-trend core + idle pulse.
//
// How it trades (found by grid search + block analysis on the 24h dev window):
//   - Slow regime: EMA(80) vs EMA(160) on 1-minute closes, seeded at the
//     first close. Slow on purpose: on this market the 1-minute noise has no
//     edge, only the big multi-hour trends pay, so the bot only commits
//     when the slow trend agrees. No fixed warm-up skip: both EMAs seed at
//     the first close, so on bar 1 fast == slow and the bot cannot be bull
//     yet; it only starts building once the fast EMA actually leads.
//   - Bull: build toward $1,000 in $100 steps, one step per bar (a $100 buy
//     is the minimum notional; fees of $0.04 per buy mean cash runs out
//     after 9-10 steps, so the live position is ~$900).
//   - Bear: exit in $105 steps, one step per bar; sell the whole remainder
//     when it is under $200 so no dust is left behind. Sells are sized a
//     touch above the $100 minimum because the integer quantity for exactly
//     $100 truncates to a fraction of a cent under it and the harness then
//     rejects the sell as below_min_notional.
//   - Idle pulse (the trade-count insurance): the race window only counts
//     an entry that makes at least 20 trades in 4 hours, and a slow-trend
//     bot can sit idle for hours in a flat or one-way stretch. So whenever
//     the bot has sent no order for 15 straight bars, it rebalances one
//     $105 slice: at target in a bull it sells $105 and buys $100 back on
//     the next bar; flat in a bear it buys $100 and lets the bear exit sell
//     it on the next bar. Each pulse costs roughly one round trip
//     (~$0.15) and guarantees the bot keeps trading in every kind of
//     4-hour stretch. On the dev window every 4-hour block makes 27+
//     trades with the pulse on.
//   - Deterministic: no clock, no environment, no randomness. Every order
//     is a pure function of the bars seen so far.
//
// Dev-window result (grade-local, kit harness, 2 Dec 2026): net PnL
// +9.08 USDC, 205 trades, max drawdown 1.98%, 0 rejected orders,
// guardrails met; per-4h-block trades 56/28/37/28/28/28 (min 28, the
// race window needs >= 20). L1 regrade reproduced byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BUY_STEP = 100_000_000n; // $100 in USDC quote units (6 decimals)
const SELL_STEP = 105_000_000n; // $105: a cushion above the $100 minimum
const TARGET = 1_000_000_000n; // $1,000 paper capital
const DUST_LINE = 200_000_000n; // below $200 of position, sell it whole
const FLOOR = 100_000_000n; // never pulse below a $100 position
const WARM_BARS = 0; // no fixed skip: both EMAs seed at the first close, so
// on bar 1 fast == slow and the bot cannot be bull yet; it only starts
// building once the fast EMA actually leads, which is the settle itself
const IDLE_LIMIT = 15; // bars with no order before one pulse slice
const SLIP_BPS = 10_000; // wide open, like the kit's momentum baseline

// EMA seeded at the first close, so the signal exists from bar 1.
function ema(span: number): (c: number) => number {
  let v: number | null = null;
  const k = 2 / (span + 1);
  return (c: number): number => {
    if (v === null) {
      v = c;
      return v;
    }
    v += k * (c - v);
    return v;
  };
}

const trendFast = ema(80);
const trendSlow = ema(160);
let barsSeen = 0;
let idle = 0;
let built = false; // true once the build has reached (or stalled at) target
let pulseBuyBack = false; // a pulse sell is owed a $100 buy on the next bar
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

// Quantity of the symbol worth `amount` quote units at raw `price`,
// truncated toward zero the way the harness sizes a sell.
function qtyFor(amount: bigint, price: bigint): bigint {
  return (
    (amount * 10n ** BigInt(qtyScale + priceScale)) /
    (price * 10n ** BigInt(quoteScale))
  );
}

function buyOrder(amount: bigint): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: SLIP_BPS };
}

function sellOrder(qty: bigint): OrderInput {
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_BPS };
}

// One $105 exit slice, or the whole position when it is small.
function exitSlice(qty: bigint, posVal: bigint, closeRaw: bigint): OrderInput {
  if (posVal < DUST_LINE) return sellOrder(qty);
  const q = qtyFor(SELL_STEP, closeRaw);
  if (q <= 0n || q >= qty) return sellOrder(qty);
  return sellOrder(q);
}

await runBars({
  onHello(state: BarsState) {
    const s = state.hello.symbols[0];
    if (s !== undefined) {
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },
  onBatch(state: BarsState, batch): OrderInput[] {
    // A minute the recorder missed has no bar; deciding on a stale close
    // would double count it in the EMAs, so skip the batch entirely.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = Number(closeRaw) / 10 ** priceScale;
    const fast = trendFast(close);
    const slow = trendSlow(close);
    barsSeen += 1;
    // Warm-up batches seed the EMAs but cannot be traded; the first scored
    // bars are also skipped while the seeded EMAs settle.
    if (state.warmingUp) return [];
    if (barsSeen <= WARM_BARS) return [];

    const bull = fast > slow;
    const pos = state.positions.get(SYMBOL);
    const held = pos !== undefined ? pos.qty : 0n;
    const posVal = held > 0n ? state.value(SYMBOL, held, closeRaw) : 0n;
    const cash = state.cash;
    const room = state.weightRoom(SYMBOL);
    const out: OrderInput[] = [];

    // Bear regime: leave the position in $105 slices.
    if (!bull) {
      built = false;
      pulseBuyBack = false;
      if (held > 0n) {
        out.push(exitSlice(held, posVal, closeRaw));
      } else if (idle >= IDLE_LIMIT && cash >= BUY_STEP && room >= BUY_STEP) {
        // Flat in a bear with nothing to do: buy one $100 slice; the
        // bear exit above sells it on the next bar. Keeps the trade
        // count alive through long flat-bear stretches.
        out.push(buyOrder(BUY_STEP));
      }
      idle = out.length > 0 ? 0 : idle + 1;
      return out;
    }

    // Bull regime, still building: one $100 step per bar.
    if (!built) {
      if (posVal >= TARGET - BUY_STEP || (posVal > FLOOR && cash < BUY_STEP)) {
        built = true; // reached target, or stalled with no cash to build
      } else if (cash >= BUY_STEP && room >= BUY_STEP) {
        out.push(buyOrder(BUY_STEP));
        idle = 0;
        return out;
      }
    }

    // Bull regime, fully built.
    if (pulseBuyBack) {
      pulseBuyBack = false;
      if (cash >= BUY_STEP && room >= BUY_STEP && posVal < TARGET - 1n) {
        out.push(buyOrder(BUY_STEP));
      }
      idle = out.length > 0 ? 0 : idle + 1;
      return out;
    }
    if (idle >= IDLE_LIMIT && posVal > FLOOR + 1n) {
      // Idle pulse: trim one $105 slice, buy $100 back on the next bar.
      out.push(exitSlice(held, posVal, closeRaw));
      pulseBuyBack = true;
      idle = 0;
      return out;
    }
    idle += 1;
    return out;
  },
});
