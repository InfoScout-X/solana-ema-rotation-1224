// Hourly Solana paper bot: EMA-gap rotation across the universe.
//
// Concentrated rotation instead of a broad basket: every 6 hours the
// seven assets are re-ranked by a MACD-style signal - the 5h vs 13h
// EMA gap normalised by price, plus the gap's own 3h slope, so an
// asset whose short trend is both above its long trend and still
// widening ranks first. Only the top three with a positive gap are
// held, at up to about 22% each; fewer than three passing means the rest of
// the book is cash automatically, which is the defensive half of the
// strategy in a falling final window. Turnover is the enemy at 10bp
// fee + 5bp slippage a side, so three brakes apply: a 6% rebalance
// band, a hysteresis bonus that lets an incumbent keep its slot
// against a marginally better challenger, and an 8-hour no-rebuy
// cooldown after a rotation sale. Bar 0 opens a 50% equal basket
// (the final has no warm-up for EMAs to form), pruned at the first
// rotation on bar 6; a holding down 6% from cost is cut immediately
// rather than waiting for the next rotation. Deterministic, past
// closes only, paper money, no wallet and no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 6;
const BAND = 0.06;
const SLIPPAGE_BPS = 300;
const TOP_N = 3;
const COOLDOWN_BARS = 8;

const history = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let target = new Map<string, number>();
let lastRebalance = -10;

function ema(values: number[], period: number, endExclusive?: number): number {
  const slice = endExclusive === undefined ? values : values.slice(0, endExclusive);
  if (slice.length === 0) return 0;
  const k = 2 / (period + 1);
  let current = slice[0];
  for (let i = 1; i < slice.length; i++) current = slice[i] * k + current * (1 - k);
  return current;
}

function emaGap(values: number[], lag = 0): number {
  const end = values.length - lag;
  if (end < 8) return 0;
  const fast = ema(values, 5, end);
  const slow = ema(values, 13, end);
  const price = values[end - 1];
  return price > 0 ? (fast - slow) / price : 0;
}

function signal(values: number[]): number {
  const gap = emaGap(values);
  const slope = gap - emaGap(values, 3);
  return gap + 0.5 * slope;
}

function plan(state: BarsState, seq: number): Map<string, number> {
  const symbols = state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => (history.get(s)?.length ?? 0) >= 14);
  const held = new Set([...state.positions.keys()]);
  const scored = symbols
    .map((s) => ({
      symbol: s,
      gap: emaGap(history.get(s)!),
      score: signal(history.get(s)!) + (held.has(s) ? 0.0015 : 0),
    }))
    .sort((a, b) => b.score - a.score);
  const cap = state.hello.caps.max_weight_bps / 10000 - 0.01;
  const picked = scored
    .filter((x) => x.gap > 0 && (cooldownUntil.get(x.symbol) ?? -1) <= seq)
    .slice(0, TOP_N);
  const weights = new Map<string, number>();
  if (picked.length === 0) {
    // No positive EMA gap anywhere: small deep-pool parking slice.
    for (const s of symbols.filter((x) => x === 'SOL' || x === 'WETH')) {
      weights.set(s, Math.min(cap, 0.1));
    }
    return weights;
  }
  const exposure = Math.min(0.66, 0.22 * picked.length);
  const totalScore = picked.reduce((a, x) => a + Math.max(0.0001, x.score), 0);
  for (const pick of picked) {
    weights.set(pick.symbol, Math.min(cap, (exposure * Math.max(0.0001, pick.score)) / totalScore));
  }
  // Rotation sales start their no-rebuy cooldown.
  for (const symbol of held) {
    if (!weights.has(symbol)) cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
  }
  return weights;
}

function execute(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  const buys: Array<{ symbol: string; amount: bigint }> = [];
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const diff = (target.get(symbol) ?? 0) * equity - held;
    if (Math.abs(diff) < BAND * equity) continue;
    if (diff < 0 && pos && pos.qty > 0n) {
      const qty = -diff >= held * 0.98
        ? pos.qty
        : (pos.qty * BigInt(Math.floor(-diff))) / BigInt(Math.max(1, Math.floor(held)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    } else if (diff > 0) {
      buys.push({ symbol, amount: BigInt(Math.floor(diff)) });
    }
  }
  let cashLeft = state.cash;
  for (const buy of buys) {
    const amount = buy.amount < cashLeft ? buy.amount : cashLeft;
    if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    const impact = state.impactBps(buy.symbol, amount);
    if (impact !== null && impact > 150n) continue;
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const list = history.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)) / 10 ** scale);
      history.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    if (seq === 0) {
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      target = new Map(symbols.map((s) => [s, 0.5 / symbols.length]));
      lastRebalance = seq;
      return execute(state);
    }
    if (seq >= ROTATE_EVERY && seq % ROTATE_EVERY === 0) {
      target = plan(state, seq);
      lastRebalance = seq;
      return execute(state);
    }
    const cuts: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.cost > 0n && Number(state.value(symbol, pos.qty)) < 0.94 * Number(pos.cost)) {
        cuts.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        target.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }
    if (cuts.length > 0) return cuts;
    if (seq === lastRebalance + 1) return execute(state);
    return [];
  },
});
