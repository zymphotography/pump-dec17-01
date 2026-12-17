// Pump.fun 6H paper sprint bot (Dec 17 round).
// Idea: most launches die quietly; a few catch early momentum. We only buy
// coins that already show repeated buy pressure (several trades, price up
// from first sight, real SOL reserve growing), size small, and exit fast:
// take profit at +30%, cut at -18%, or bail when momentum stalls for a while.
// Deterministic: decisions depend only on harness events, never on clocks
// or randomness.
import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
// Position budget: at most 4% of starting capital per coin, capped by the
// curve's own max-buy rule, and never more than 6 coins at once.
const MAX_POSITIONS = 6;
const TAKE_PROFIT = 1.30;
const STOP_LOSS = 0.82;
const STALL_BATCHES = 180; // batches without a new price high -> exit; 6h window rewards speed
const MIN_TRADES = 4;
const MIN_PRICE_GAIN = 1.12; // price vs first sight
const MIN_REAL_SOL = 3n * LAMPORTS; // some real money already in the curve
const MAX_REAL_SOL = 70n * LAMPORTS; // too late / too crowded past this

interface Track {
  firstPrice: number;
  peakPrice: number;
  lastHighSeq: number;
  entryPrice: number; // 0 when not held
  boughtSeq: number;
}

const tracks = new Map<string, Track>();
let startCash = 0n;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onHello(state) {
    startCash = state.cash;
  },
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Refresh price tracks from every curve we know about.
    for (const mint of state.curves.keys()) {
      const p = priceOf(state, mint);
      if (p === null || p <= 0) continue;
      let t = tracks.get(mint);
      if (!t) {
        t = { firstPrice: p, peakPrice: p, lastHighSeq: batch.seq, entryPrice: 0, boughtSeq: -1 };
        tracks.set(mint, t);
      }
      if (p > t.peakPrice) {
        t.peakPrice = p;
        t.lastHighSeq = batch.seq;
      }
    }

    // Exits first: profit, stop, stall, or curve completed.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const t = tracks.get(mint);
      const p = priceOf(state, mint);
      const curve = state.curves.get(mint);
      if (!t || p === null) continue;
      if (t.entryPrice === 0) t.entryPrice = p; // fill landed; anchor here
      const ratio = p / t.entryPrice;
      const stalled = batch.seq - t.lastHighSeq > STALL_BATCHES;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || stalled || curve?.complete) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
        t.entryPrice = 0;
      }
    }

    // Entries: momentum with real reserve behind it, small size.
    const held = state.committedPositionCount();
    if (held < MAX_POSITIONS && orders.length < maxOrders) {
      const budget = startCash / 25n; // 4% of starting capital
      const candidates: { mint: string; gain: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        if (curve.trades < MIN_TRADES) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
        if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
        const t = tracks.get(mint);
        const p = priceOf(state, mint);
        if (!t || p === null) continue;
        const gain = p / t.firstPrice;
        if (gain < MIN_PRICE_GAIN) continue;
        if (p < t.peakPrice * 0.92) continue; // already rolling over
        candidates.push({ mint, gain });
      }
      candidates.sort((a, b) => b.gain - a.gain);
      for (const { mint } of candidates) {
        if (orders.length >= maxOrders) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
        const cap = state.maxBuyLamports(mint);
        const spend = budget < cap ? budget : cap;
        if (spend <= 0n) continue;
        if (spend > state.freeCashLamports() / 2n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: 1200 });
        const t = tracks.get(mint);
        const p = priceOf(state, mint);
        if (t && p !== null) {
          t.entryPrice = p;
          t.boughtSeq = batch.seq;
        }
      }
    }
    return orders;
  },
});
