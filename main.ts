// Pump Sprint: deterministic momentum bot for the pumpfun-replay template.
// Paper money only. No clock, no randomness, no network: every decision is a
// pure function of the batches the harness delivered, so the two graded
// executions produce byte-identical order logs.
//
// Idea: on a bonding curve the only durable edge available to a late,
// latency-bound buyer is continuation of broad, still-young buying pressure.
// We therefore buy only coins that already show (a) real SOL in the curve,
// (b) many distinct recent buyers, (c) buy volume dominating sell volume in
// the recent window, and (d) a moderate price rise -- strong enough to prove
// demand, not so extended that we are exit liquidity. Exits are mechanical:
// take-profit, stop-loss, a trailing stop once a gain is banked in price
// terms, and a time stop so a dead coin never occupies one of the five
// position slots. One entry per coin, ever: breadth across coins is what
// keeps a single rug from deciding the run, and the guardrail wants at
// least twenty round trips anyway.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 10; // curve must hold at least this much real SOL
const MAX_REAL_SOL = 70; // past this the easy part of the curve is gone
const MIN_TRADES = 25; // some history must exist before we trust the tape
const WINDOW_SLOTS = 1600; // recent-flow window, in slots
const MIN_WINDOW_BUY_SOL = 2.5; // recent gross buying
const MIN_BUY_SHARE = 0.62; // buys / (buys + sells) by SOL in the window
const MIN_UNIQUE_BUYERS = 12; // breadth of demand, not one whale
const MIN_RISE = 0.12; // price rise across the window
const MAX_RISE = 1.6; // beyond this we refuse to chase
const MAX_AGE_SLOTS = 90000; // ignore stale coins
const ORDER_SOL = 0.45; // target ticket; capped by the 1%-of-reserve rule
const MIN_TICKET_SOL = 0.06; // below this fees eat the trade

// --- exit rules ----------------------------------------------------------
const TAKE_PROFIT = 0.3; // sell everything at +30% mark-to-cost
const STOP_LOSS = -0.08; // cut at -8%: momentum that fails, fails fast
const TRAIL_ARM = 0.18; // trailing stop arms once peak gain reaches +18%
const TRAIL_GIVEBACK = 0.12; // then sell on a 12% fall from the peak price
const TIME_STOP_SLOTS = 7000; // flat-or-dead coins are recycled
const MOMENTUM_DEATH_SHARE = 0.72; // recent sell share that kills a hold

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  mint: string;
  firstSlot: number;
  createdSlot: number | null;
  trades: number;
  price: number; // virtual quote per token, in SOL units (scaled)
  realSol: number;
  complete: boolean;
  flow: Flow[]; // recent trades only, pruned to a few windows
  priceMarks: { slot: number; price: number }[];
  entered: boolean;
  lastTradeSlot: number;
  entrySlot: number;
  peakPrice: number;
  exitSent: boolean;
}

const coins = new Map<string, Coin>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e9 before dividing so small prices keep float precision.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstSlot: slot,
      createdSlot: null,
      trades: 0,
      price: 0,
      realSol: 0,
      complete: false,
      flow: [],
      priceMarks: [],
      entered: false,
      lastTradeSlot: -1,
      entrySlot: -1,
      peakPrice: 0,
      exitSent: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): Set<Coin> {
  const touched = new Set<Coin>();
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    touched.add(c);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.realSol = 0;
    } else if (e.event === 'TradeEvent') {
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      c.flow.push({
        slot: e.slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        buyer: e.is_buy ? e.user : null,
      });
      if (c.priceMarks.length === 0 || e.slot - c.priceMarks[c.priceMarks.length - 1].slot >= 100) {
        c.priceMarks.push({ slot: e.slot, price: c.price });
      }
    } else {
      c.complete = true;
    }
  }
  // Prune old flow/marks for the coins this batch touched. Untouched coins
  // keep stale entries, but every reader filters by slot, so decisions are
  // unchanged and the per-batch cost stays proportional to the batch.
  const horizon = batch.slot - WINDOW_SLOTS * 3;
  for (const c of touched) {
    while (c.flow.length > 0 && c.flow[0].slot < horizon) c.flow.shift();
    while (c.priceMarks.length > 1 && c.priceMarks[0].slot < horizon) c.priceMarks.shift();
  }
  return touched;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  uniqueBuyers: number;
  rise: number;
}

function windowStats(c: Coin, nowSlot: number): WindowStats {
  const from = nowSlot - WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (f.slot < from) continue;
    buySol += f.buySol;
    sellSol += f.sellSol;
    if (f.buyer) buyers.add(f.buyer);
  }
  let oldPrice = 0;
  for (const m of c.priceMarks) {
    if (m.slot <= from) oldPrice = m.price;
    else break;
  }
  if (oldPrice === 0 && c.priceMarks.length > 0) oldPrice = c.priceMarks[0].price;
  const rise = oldPrice > 0 ? c.price / oldPrice - 1 : 0;
  return { buySol, sellSol, uniqueBuyers: buyers.size, rise };
}

function entryScore(c: Coin, nowSlot: number): number | null {
  if (c.entered || c.complete) return null;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return null;
  if (c.trades < MIN_TRADES) return null;
  const age = nowSlot - (c.createdSlot ?? c.firstSlot);
  if (age > MAX_AGE_SLOTS) return null;
  const w = windowStats(c, nowSlot);
  if (w.buySol < MIN_WINDOW_BUY_SOL) return null;
  const total = w.buySol + w.sellSol;
  if (total <= 0 || w.buySol / total < MIN_BUY_SHARE) return null;
  if (w.uniqueBuyers < MIN_UNIQUE_BUYERS) return null;
  if (w.rise < MIN_RISE || w.rise > MAX_RISE) return null;
  // Rank qualifying coins: broad, strong, not-yet-extended demand first.
  const share = w.buySol / total;
  return Math.log1p(w.buySol) * share * Math.min(w.uniqueBuyers, 30) / (1 + Math.max(0, w.rise));
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const nowSlot = batch.slot;

  // --- exits first: freeing a slot matters more than opening one --------
  for (const [mint, holding] of state.positions) {
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    // A rejected or failed sell must not lock the slot forever: only a sell
    // still in flight suppresses a fresh exit decision.
    let sellPending = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
    }
    if (sellPending) continue;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    const costSol = Number(holding.cost_lamports) / 1e9;
    // Mark value: tokens held times current curve price. Token amounts are
    // raw units; priceOf already carries the same scaling for every coin,
    // and cost is in SOL, so the ratio needs the raw token count scaled by
    // the virtual reserves ratio -- use value = tokens * vq / vt directly.
    const curve = state.curves.get(mint);
    let gain = 0;
    if (curve && curve.virtual_token_reserves > 0n && costSol > 0) {
      const valueLamports =
        (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      gain = Number(valueLamports) / Number(holding.cost_lamports) - 1;
    }
    const heldSlots = c.entrySlot >= 0 ? nowSlot - c.entrySlot : 0;
    const w = windowStats(c, nowSlot);
    const total = w.buySol + w.sellSol;
    const sellShare = total > 0 ? w.sellSol / total : 0;
    const peakGainPrice = c.peakPrice > 0 && c.price > 0 ? c.price / c.peakPrice - 1 : 0;

    let sell = false;
    if (gain >= TAKE_PROFIT) sell = true;
    else if (gain <= STOP_LOSS) sell = true;
    else if (gain >= TRAIL_ARM && peakGainPrice <= -TRAIL_GIVEBACK) sell = true;
    else if (heldSlots >= TIME_STOP_SLOTS) sell = true;
    else if (heldSlots >= 800 && sellShare >= MOMENTUM_DEATH_SHARE && gain < 0.05) sell = true;

    if (sell) {
      c.exitSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }

  // --- entries -----------------------------------------------------------
  const committed = state.committedPositionCount();
  const freeSlots = state.hello.caps.max_open_positions - committed;
  if (freeSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
    const candidates: { c: Coin; score: number }[] = [];
    // Entries are triggered by fresh buying, so only coins that traded in
    // this batch are scored. That keeps the per-batch cost proportional to
    // the batch instead of the whole universe, well inside the wall budget.
    for (const c of touched) {
      if (c.entered || nowSlot - c.lastTradeSlot > 2) continue;
      const s = entryScore(c, nowSlot);
      if (s !== null) candidates.push({ c, score: s });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let freeCash = state.freeCashLamports();
    let opened = 0;
    for (const { c } of candidates) {
      if (opened >= freeSlots) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      const target = BigInt(Math.round(ORDER_SOL * 1e9));
      const amount = cap < target ? cap : target;
      if (amount < BigInt(Math.round(MIN_TICKET_SOL * 1e9))) continue;
      if (amount + state.txFeeLamports() > freeCash) continue;
      // Keep a cash buffer so exits and later, better entries stay possible.
      if (freeCash - amount < SOL / 2n) continue;
      c.entered = true;
      c.entrySlot = nowSlot;
      c.peakPrice = c.price;
      c.exitSent = false;
      freeCash -= amount + state.txFeeLamports();
      opened += 1;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: amount,
        max_slippage_bps: 800,
      });
    }
  }

  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
