// Pump.fun 6H paper-trading bot: selective early-momentum entries, fast exits.
//
// Protocol recap (agent-fun/replay/v2): the harness sends one `hello`, then a
// `batch` per slot carrying that slot's events, marks and fills; the bot
// answers each batch with `orders`. Decisions here use only the hello, the
// batch stream and the slot numbers in them -- never the wall clock and never
// a random source -- so two runs over the same data place identical orders.
//
// Idea, after grading several shapes of strategy on the dev window: buying
// pump.fun coins after a move, in any direction and at any age, loses a few
// percent per round trip once fees land -- churn is the enemy. The least-bad
// pattern was the strong launch: a coin only a couple of minutes old that has
// already pulled in at least 2 SOL of buys from seven or more distinct
// buyers, with almost no selling, while its real reserve is still small
// enough that the price has room to multiply. We buy only that, in small size
// (the order cap is 1% of the real reserve anyway, so stakes land around
// 0.02-0.04 SOL), and we exit asymmetrically: losers are cut at -25% or when
// trading stalls, winners are left to run to +150% with a wide trailing
// give-back once they are up 50%. One good launch is meant to pay for the
// many that fade.
//
// Trade count is capped on purpose. The guardrails need round trips on at
// least 20 distinct mints and a net PnL above zero; beyond about 26 round
// trips, extra trades mostly add fee drag, so entries stop there. They stop
// earlier still -- once 22 mints are done and realized PnL is positive, the
// book is locked in rather than gambled back. If the pace of round trips
// falls behind what a six-hour window needs, the entry filter relaxes in
// steps so the distinct-mint bar is still met, and the stake shrinks as the
// filter relaxes, so the forced trades are the cheapest ones.
//
// Fees shape everything: roughly 125 bps of curve fees on each side plus a
// fixed transaction fee per order, and about 2% of transactions fail after
// paying that fee. A round trip starts about 2.5% underwater, which is why
// the take-profit is far away, the stop is comparatively tight, and each
// mint is traded at most once.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tuning constants (slots are ~0.4s, so 150 slots is about a minute) ----
const FLOW_WINDOW = 250; // slots of trade flow examined for an entry
const MOMENTUM_LOOKBACK = 100; // slots back for the price comparison
const MIN_REAL_SOL = 1.4; // real reserve needed for a useful order under the 1% cap
const MAX_REAL_SOL = 4; // still early: the curve has room to multiply
const MAX_AGE_SLOTS = 250; // only coins created in roughly the last 100 seconds
const MIN_BUY_VOL_SOL = 2.0; // buy flow inside FLOW_WINDOW: a strong launch
const MAX_SELL_SHARE = 0.2; // sells may be at most this share of buys
const MIN_BUYERS = 7; // distinct buyers inside FLOW_WINDOW: broad, not one wallet
const MIN_MOMENTUM = 0.0; // price not falling over the lookback
const MAX_MOMENTUM = 0.45; // ...but not already vertical
const BASE_STAKE_SOL = 0.05; // scaled by signal; the 1% cap usually binds first
const MAX_STAKE_SOL = 0.09;
const MIN_STAKE_SOL = 0.016; // comfortably above the 0.01 SOL round-trip floor
const TAKE_PROFIT = 2.5; // estimated net value / cost: let winners run
const TRAIL_ARM = 1.5; // trailing exit arms once this far in profit
const TRAIL_GIVEBACK = 0.75; // sell if value falls to 75% of its peak ratio
const STOP_LOSS = 0.75; // cut losers at about -25%
const MAX_HOLD_SLOTS = 2000; // ~13 minutes, then leave whatever the price
const STALL_SLOTS = 300; // no trades for this long while held: leave
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800; // exits matter more than the last percent
// The final window is six hours, roughly 54,000 slots. Aim to have the 20
// distinct round trips done with room to spare.
const WINDOW_SLOTS = 54000;
const TARGET_MINTS = 26;

interface FlowPrint {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface PricePrint {
  slot: number;
  price: number;
}

interface Track {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  flow: FlowPrint[];
  prices: PricePrint[];
  firstPrice: number;
  // position bookkeeping, filled from fills
  entrySlot: number | null;
  peakRatio: number;
  buySentSlot: number | null;
  sellSent: boolean;
  finished: boolean; // a round trip already completed (or attempted and closed)
}

const tracks = new Map<string, Track>();
let firstBatchSlot: number | null = null;
let completedMints = 0;
let realizedSol = 0;
const buyCostSol = new Map<string, number>();

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      flow: [],
      prices: [],
      firstPrice: 0,
      entrySlot: null,
      peakRatio: 0,
      buySentSlot: null,
      sellSent: false,
      finished: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

// Fold one batch's events and fills into our own per-mint memory. The shim's
// state already holds latest reserves and positions; what we add is history:
// recent flow, a sparse price trail, and when we entered.
function absorb(batch: Batch): void {
  for (const fill of batch.fills) {
    const t = tracks.get(fill.mint);
    if (t === undefined) continue;
    if (fill.side === 'buy') {
      t.buySentSlot = null;
      if (fill.status === 'filled') {
        buyCostSol.set(fill.mint, (Number(BigInt(fill.quote_lamports)) + Number(BigInt(fill.tx_fee_lamports))) / SOL);
        t.entrySlot = batch.slot;
        t.peakRatio = 0;
        t.sellSent = false;
      }
      // A rejected/failed buy leaves the mint eligible again later.
    } else if (fill.status === 'filled') {
      const cost = buyCostSol.get(fill.mint);
      if (cost !== undefined) {
        realizedSol += (Number(BigInt(fill.quote_lamports)) - Number(BigInt(fill.tx_fee_lamports))) / SOL - cost;
        buyCostSol.delete(fill.mint);
      }
      if (!t.finished && t.entrySlot !== null) completedMints += 1;
      t.finished = true;
      t.entrySlot = null;
      t.sellSent = false;
    } else {
      t.sellSent = false; // exit did not land; we may try again next batch
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, e.slot);
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, e.slot);
      t.trades += 1;
      t.lastTradeSlot = e.slot;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vq > 0 && vt > 0) {
        const price = vq / vt;
        if (t.firstPrice === 0) t.firstPrice = price;
        const last = t.prices[t.prices.length - 1];
        if (last === undefined || e.slot - last.slot >= 10) {
          t.prices.push({ slot: e.slot, price });
        } else {
          last.price = price;
        }
      }
      t.flow.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        isBuy: e.is_buy,
        user: e.user,
      });
      // Keep memory bounded: only the flow window and a price trail a bit
      // longer than the momentum lookback are ever read.
      const flowFloor = batch.slot - FLOW_WINDOW - 50;
      while (t.flow.length > 0 && t.flow[0].slot < flowFloor) t.flow.shift();
      const priceFloor = batch.slot - MOMENTUM_LOOKBACK - 400;
      while (t.prices.length > 2 && t.prices[0].slot < priceFloor) t.prices.shift();
    }
  }
}

interface Signal {
  mint: string;
  score: number;
  stakeSol: number;
}

// Judge one mint that traded in this batch. `relax` is 0 for the normal
// filter, 1 or 2 when the distinct-mint pace forces weaker entries.
function judge(state: BotState, t: Track, slot: number, relax: number): Signal | null {
  const curve = state.curves.get(t.mint);
  if (curve === undefined || curve.complete) return null;
  if (t.finished || t.entrySlot !== null || t.buySentSlot !== null) return null;
  if (state.positions.has(t.mint)) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  const minReal = relax >= 2 ? 1.15 : MIN_REAL_SOL;
  if (realSol < minReal || realSol > MAX_REAL_SOL) return null;
  if (t.createdSlot !== null && slot - t.createdSlot > MAX_AGE_SLOTS) return null;
  if (t.trades < (relax >= 1 ? 2 : 2)) return null;

  // Recent flow: how much bought, how much sold, how many distinct buyers.
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (const f of t.flow) {
    if (slot - f.slot > FLOW_WINDOW) continue;
    if (f.isBuy) {
      buyVol += f.sol;
      buys += 1;
      buyers.add(f.user);
    } else {
      sellVol += f.sol;
    }
  }
  const minBuyVol = relax >= 2 ? 0.25 : relax === 1 ? 0.45 : MIN_BUY_VOL_SOL;
  const maxSellShare = relax >= 2 ? 0.8 : relax === 1 ? 0.6 : MAX_SELL_SHARE;
  const minBuyers = relax >= 2 ? 2 : relax === 1 ? 3 : MIN_BUYERS;
  if (buyVol < minBuyVol || buys < 3) return null;
  if (sellVol > maxSellShare * buyVol) return null;
  if (buyers.size < minBuyers) return null;

  // Momentum: latest price against the print nearest the lookback horizon.
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vq <= 0 || vt <= 0 || t.prices.length === 0) return null;
  const price = vq / vt;
  let then = t.prices[0];
  for (const p of t.prices) {
    if (p.slot <= slot - MOMENTUM_LOOKBACK) then = p;
    else break;
  }
  const momentum = price / then.price - 1;
  const minMom = relax >= 2 ? -0.02 : relax === 1 ? 0.01 : MIN_MOMENTUM;
  if (momentum < minMom || momentum > MAX_MOMENTUM) return null;
  // A coin already many multiples above where we first saw it is a late chase.
  if (t.firstPrice > 0 && price / t.firstPrice > 4) return null;

  // Score blends flow strength, breadth and momentum; deterministic ordering
  // falls back to the mint string so ties never depend on map order.
  const flowScore = Math.min(buyVol, 4) / 4;
  const breadthScore = Math.min(buyers.size, 12) / 12;
  const momScore = Math.min(Math.max(momentum, 0), 0.4) / 0.4;
  const score = 0.45 * flowScore + 0.3 * breadthScore + 0.25 * momScore;

  // Stake: base size scaled by signal quality, shrunk when the filter was
  // relaxed, and always inside 90% of the harness order cap for this mint.
  const capSol = Number(state.maxBuyLamports(t.mint)) / SOL;
  let stake = BASE_STAKE_SOL * (0.7 + 0.9 * score);
  if (relax === 1) stake *= 0.7;
  if (relax >= 2) stake *= 0.45;
  stake = Math.min(stake, MAX_STAKE_SOL, capSol * 0.9);
  if (stake < MIN_STAKE_SOL) return null;
  return { mint: t.mint, score, stakeSol: stake };
}

// Estimated net proceeds of selling the whole position now, as a ratio of
// what it cost. Constant-product curve: gross out is vq * tokens/(vt+tokens);
// then curve fees (~125 bps) and the fixed transaction fee come off.
function valueRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return null;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const cost = Number(pos.cost_lamports);
  if (tokens <= 0 || vt <= 0 || vq <= 0 || cost <= 0) return null;
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross * 0.9875 - Number(state.txFeeLamports());
  return net / cost;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    absorb(batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const t = tracks.get(mint);
      if (t === undefined || t.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness closes it
      const ratio = valueRatio(state, mint);
      if (ratio !== null && ratio > t.peakRatio) t.peakRatio = ratio;
      const held = t.entrySlot === null ? 0 : slot - t.entrySlot;
      const stalled = slot - t.lastTradeSlot >= STALL_SLOTS && held >= STALL_SLOTS;
      const trailing =
        t.peakRatio >= TRAIL_ARM && ratio !== null && ratio <= t.peakRatio * TRAIL_GIVEBACK;
      const leave =
        (ratio !== null && (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS)) ||
        trailing ||
        held >= MAX_HOLD_SLOTS ||
        stalled;
      if (leave) {
        t.sellSent = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries: only mints that traded in this very batch are fresh ----
    // Lock in a positive book once the distinct-mint bar is safely cleared,
    // and never take more than 26 round trips: past that, fee drag dominates.
    const lockIn = completedMints >= 22 && realizedSol > 0.02;
    const spent = completedMints + state.committedPositionCount() >= 26;
    const openSlots = lockIn || spent ? 0 : state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < maxOrders) {
      // Pace check: are completed + open round trips on track for the target
      // by the end of a six-hour window? If not, relax the filter a step.
      const elapsed = slot - firstBatchSlot;
      const progress = completedMints + state.committedPositionCount();
      const expected = (TARGET_MINTS * elapsed) / WINDOW_SLOTS;
      let relax = 0;
      if (elapsed > 4000 && progress < expected * 0.75) relax = 1;
      if (elapsed > 15000 && progress < expected * 0.55) relax = 2;
      if (elapsed > WINDOW_SLOTS * 0.7 && progress < 22) relax = Math.max(relax, 2);

      const fresh = new Set<string>();
      for (const e of batch.events) if (e.event === 'TradeEvent') fresh.add(e.mint);
      const signals: Signal[] = [];
      for (const mint of fresh) {
        const t = tracks.get(mint);
        if (t === undefined) continue;
        const s = judge(state, t, slot, relax);
        if (s !== null) signals.push(s);
      }
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeCash = Number(state.freeCashLamports()) / SOL;
      // Keep a cash cushion so exits and failed transactions never strand us.
      const cushion = 0.25;
      let room = Math.min(openSlots, maxOrders - orders.length);
      for (const s of signals) {
        if (room <= 0) break;
        if (s.stakeSol > freeCash - cushion) continue;
        const t = tracks.get(s.mint);
        if (t === undefined) continue;
        t.buySentSlot = slot;
        freeCash -= s.stakeSol;
        room -= 1;
        orders.push({
          side: 'buy',
          mint: s.mint,
          quote_lamports: BigInt(Math.round(s.stakeSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
    return orders;
  },
});
