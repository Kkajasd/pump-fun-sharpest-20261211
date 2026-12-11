// Confirmed Climb — a defensive paper-trading bot for the pump.fun replay.
//
// Idea, in one line: do not chase the first spike; buy only a climb that is
// still standing a little later. On the published dev window, a coin up at
// least 40% over ~188 slots whose uptrend was already in place 113 slots
// earlier (and whose price has not fallen back below that earlier level)
// kept rising over the next ~75 slots far more often than a fresh spike did,
// while dips, fresh launches and one-off whale buys all bled. So this bot:
//
//   * waits for that persistence confirmation, plus signs of a real crowd
//     (many trades and many distinct buyers recently), a young curve, and
//     no vertical final lurch in the last 25 slots;
//   * sizes in tiers — confirmed climbs largest, weaker confirmations
//     smaller, and tiny "breadth" trades only when the run still needs
//     distinct coins for the guardrail;
//   * leaves quickly: a hard time exit, a modest take-profit (banking a
//     confirmed climb beats riding it into the usual collapse), a
//     stop-loss, an early momentum-break cut and a trailing exit;
//   * protects a winning run by shrinking (then stopping) new risk once
//     equity is comfortably above the starting cash, and stops opening
//     risk altogether after a deep loss, breadth trades excepted.
//
// Everything is deterministic: no clock, no randomness, no environment.
// Decisions use only the batches the harness sends. Node 22, stdlib only
// (the vendored shim in vendor/ speaks the wire protocol).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- signal shape (slots; the dev window runs ~4.7 slots per second) ----
const MOM_WINDOW = 188; // look-back for the climb itself
const CONFIRM_LAG = 113; // the climb must already have existed this long ago
const ACTIVITY_WINDOW = 113; // crowd measurement window
const LURCH_WINDOW = 25; // final-lurch measurement window
const HISTORY_SLOTS = 700; // per-coin memory kept

// ---- exits ----
const MAX_HOLD_SLOTS = 80;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.16;
const BREAK_LOSS = -0.08; // early cut once past the first moments
const BREAK_AFTER = 25;
const TRAIL_ARM = 0.12; // peak gain that arms the trailing exit
const TRAIL_DROP = 0.07; // fall from peak that triggers it

// ---- sizing / risk (SOL) ----
const SIZE_STRONG = 0.25;
const SIZE_MEDIUM = 0.09;
const SIZE_BREADTH = 0.015;
const SIZE_BREADTH_LATE = 0.012;
const MIN_TRADE = 0.011; // guardrail round trips need >= 0.01 bought
const RESERVE_SHARE = 0.0098; // stay under the 1%-of-real-reserve order cap
const MAX_POSITIONS = 5;
const COOLDOWN_SLOTS = 500; // per coin, after an entry attempt resolves
const PROFIT_SHRINK_AT = 0.35; // equity gain (SOL) where sizes halve
const PROFIT_STOP_AT = 0.7; // equity gain where new risk stops
const LOSS_STOP_AT = -0.5; // equity loss where new risk stops
const BREADTH_TARGET = 22; // distinct coins to aim for (guardrail: 20)

interface Tick {
  slot: number;
  price: number; // lamports per token base unit, as a float ratio
  realSol: number;
}

interface Flow {
  slot: number;
  buyer: string | null; // user when this trade was a buy, else null
}

interface Coin {
  ticks: Tick[];
  flow: Flow[];
  createdSlot: number | null;
  cooldownUntil: number;
  // open-position bookkeeping (null when flat)
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  exitWanted: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const boughtMints = new Set<string>(); // filled buys >= guardrail minimum
let firstSlot = -1;
let startCash = 0;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      ticks: [],
      flow: [],
      createdSlot: null,
      cooldownUntil: -1,
      entrySlot: -1,
      entryPrice: 0,
      peakPrice: 0,
      exitWanted: false,
      sellPending: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Latest tick at or before `slot`, or null.
function tickAt(c: Coin, slot: number): Tick | null {
  const t = c.ticks;
  let lo = 0;
  let hi = t.length - 1;
  let found: Tick | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid].slot <= slot) {
      found = t[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// Return of the price now versus the price `window` slots ago.
function retOver(c: Coin, now: Tick, window: number): number | null {
  const then = tickAt(c, now.slot - window);
  if (then === null || then.price <= 0) return null;
  // Require the reference tick to be reasonably close to the window edge,
  // so a coin that was silent for ages does not fake a "climb".
  if (now.slot - window - then.slot > 60) return null;
  return now.price / then.price - 1;
}

function crowd(c: Coin, slot: number, window: number): { trades: number; buyers: number } {
  const buyers = new Set<string>();
  let trades = 0;
  for (let i = c.flow.length - 1; i >= 0; i--) {
    const f = c.flow[i];
    if (f.slot < slot - window) break;
    trades++;
    if (f.buyer !== null) buyers.add(f.buyer);
  }
  return { trades, buyers: buyers.size };
}

// Was a climb of at least `thresh` over MOM_WINDOW already in place
// `lag` slots ago, with the price since holding at/above `keep` of then?
function confirmed(c: Coin, now: Tick, thresh: number, lag: number, keep: number): boolean {
  const then = tickAt(c, now.slot - lag);
  if (then === null || then.price <= 0) return false;
  if (now.slot - lag - then.slot > 40) return false;
  if (now.price < then.price * keep) return false;
  const before = tickAt(c, then.slot - MOM_WINDOW);
  if (before === null || before.price <= 0) return false;
  if (then.slot - MOM_WINDOW - before.slot > 60) return false;
  return then.price / before.price - 1 >= thresh;
}

type Tier = 'strong' | 'medium' | 'breadth' | 'breadthLate';

function classify(c: Coin, now: Tick, elapsed: number): Tier | null {
  const mom = retOver(c, now, MOM_WINDOW);
  if (mom === null) return null;
  const lurch = retOver(c, now, LURCH_WINDOW);
  const age = c.createdSlot === null ? null : now.slot - c.createdSlot;
  const crowdNow = crowd(c, now.slot, ACTIVITY_WINDOW);

  const strongShape =
    mom >= 0.4 &&
    now.realSol >= 8 &&
    now.realSol <= 82 &&
    (age === null || age <= 1800) &&
    crowdNow.trades >= 35 &&
    crowdNow.buyers >= 18 &&
    lurch !== null &&
    lurch >= -0.06 &&
    lurch <= 0.12;
  if (strongShape && confirmed(c, now, 0.4, CONFIRM_LAG, 1.0)) return 'strong';

  const mediumShape =
    mom >= 0.3 &&
    now.realSol >= 5 &&
    now.realSol <= 82 &&
    (age === null || age <= 2500) &&
    crowdNow.trades >= 25 &&
    crowdNow.buyers >= 12 &&
    lurch !== null &&
    lurch >= -0.08 &&
    lurch <= 0.15;
  if (mediumShape && confirmed(c, now, 0.3, 75, 0.99)) return 'medium';

  // Breadth trades exist only to reach the distinct-coin guardrail; they
  // stay tiny and only unlock as the window wears on without enough coins.
  const needBreadth =
    (elapsed > 45_000 && boughtMints.size < BREADTH_TARGET) ||
    (elapsed > 25_000 && boughtMints.size < 14);
  if (
    needBreadth &&
    mom >= 0.22 &&
    now.realSol >= 3 &&
    crowdNow.trades >= 15 &&
    confirmed(c, now, 0.22, 38, 0.98)
  ) {
    return 'breadth';
  }
  if (
    elapsed > 80_000 &&
    boughtMints.size < 20 &&
    mom >= 0.15 &&
    now.realSol >= 2 &&
    crowdNow.trades >= 10
  ) {
    return 'breadthLate';
  }
  return null;
}

function tierSize(tier: Tier): number {
  if (tier === 'strong') return SIZE_STRONG;
  if (tier === 'medium') return SIZE_MEDIUM;
  if (tier === 'breadth') return SIZE_BREADTH;
  return SIZE_BREADTH_LATE;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    total += (Number(holding.token_amount) * price) / LAMPORTS;
  }
  return total;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) {
    firstSlot = batch.slot;
    startCash = Number(state.hello.capital.lamports) / LAMPORTS;
  }
  const elapsed = batch.slot - firstSlot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Learn from fills first: mark breadth progress and clear exit state.
  for (const fill of batch.fills) {
    const c = coinFor(fill.mint);
    if (fill.side === 'buy' && fill.status === 'filled') {
      if (Number(fill.quote_lamports) >= 10_000_000) boughtMints.add(fill.mint);
      const tokens = Number(fill.token_amount);
      if (tokens > 0) {
        c.entryPrice = Number(fill.quote_lamports) / tokens;
        c.peakPrice = c.entryPrice;
        if (c.entrySlot < 0) c.entrySlot = fill.decided_slot;
      }
    }
    if (fill.side === 'sell') {
      c.sellPending = false;
      if (fill.status === 'filled') {
        c.entrySlot = -1;
        c.entryPrice = 0;
        c.peakPrice = 0;
        c.exitWanted = false;
        c.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
      }
    }
    if (fill.side === 'buy' && fill.status !== 'filled') {
      // A refused/failed buy: brief pause, then the signal may retry.
      c.entrySlot = -1;
      c.cooldownUntil = Math.max(c.cooldownUntil, batch.slot + 12);
    }
  }

  // Fold this batch's events into per-coin history.
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        c.ticks.push({
          slot: e.slot,
          price: Number(e.virtual_quote_reserves) / vt,
          realSol: 0,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        c.ticks.push({
          slot: e.slot,
          price: Number(e.virtual_quote_reserves) / vt,
          realSol: Number(e.real_quote_reserves) / LAMPORTS,
        });
      }
      c.flow.push({ slot: e.slot, buyer: e.is_buy ? e.user : null });
      touched.add(e.mint);
    }
    // Trim old history so a long window stays cheap.
    const cutoff = batch.slot - HISTORY_SLOTS;
    while (c.ticks.length > 0 && c.ticks[0].slot < cutoff) c.ticks.shift();
    while (c.flow.length > 0 && c.flow[0].slot < cutoff) c.flow.shift();
    if (c.ticks.length > 900) c.ticks.splice(0, c.ticks.length - 900);
    if (c.flow.length > 900) c.flow.splice(0, c.flow.length - 900);
  }

  // ---- exits: decide for every held coin, every batch ----
  for (const [mint, holding] of state.positions) {
    const c = coinFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    if (c.entryPrice <= 0) {
      // Position appeared without a fill we tracked (defensive): anchor now.
      c.entryPrice = price;
      c.peakPrice = price;
      c.entrySlot = batch.slot;
    }
    if (price > c.peakPrice) c.peakPrice = price;
    const gain = price / c.entryPrice - 1;
    const held = batch.slot - c.entrySlot;
    const trailHit =
      c.peakPrice / c.entryPrice - 1 >= TRAIL_ARM && price / c.peakPrice - 1 <= -TRAIL_DROP;
    if (
      held >= MAX_HOLD_SLOTS ||
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      (held >= BREAK_AFTER && gain <= BREAK_LOSS) ||
      trailHit ||
      curve.complete
    ) {
      c.exitWanted = true;
    }
    if (c.exitWanted && !c.sellPending && !curve.complete) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
      });
      c.sellPending = true;
    }
  }

  // ---- entries ----
  const gainSol = equitySol(state) - startCash;
  const riskStopped = gainSol >= PROFIT_STOP_AT || gainSol <= LOSS_STOP_AT;
  const sizeScale = gainSol >= PROFIT_SHRINK_AT ? 0.5 : 1;
  const committed = state.committedPositionCount();
  let slotsFree = MAX_POSITIONS - committed;
  if (slotsFree > 0 && orders.length < 14) {
    interface Candidate {
      mint: string;
      tier: Tier;
      score: number;
      realSol: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      const c = coinFor(mint);
      if (batch.slot < c.cooldownUntil) continue;
      if (c.entrySlot >= 0) continue; // a buy is already in flight / held
      const now = c.ticks[c.ticks.length - 1];
      if (now === undefined || now.slot !== batch.slot) continue;
      const tier = classify(c, now, elapsed);
      if (tier === null) continue;
      if (riskStopped && tier !== 'breadth' && tier !== 'breadthLate') continue;
      const crowdNow = crowd(c, now.slot, ACTIVITY_WINDOW);
      const tierRank = tier === 'strong' ? 3 : tier === 'medium' ? 2 : 1;
      candidates.push({
        mint,
        tier,
        score: tierRank * 1000 + crowdNow.buyers,
        realSol: now.realSol,
      });
    }
    // Deterministic order: best score first, mint as tie-break.
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    for (const cand of candidates) {
      if (slotsFree <= 0 || orders.length >= 14) break;
      const want = tierSize(cand.tier) * (cand.tier === 'strong' || cand.tier === 'medium' ? sizeScale : 1);
      const size = Math.min(want, cand.realSol * RESERVE_SHARE, freeCash - 0.01);
      if (size < MIN_TRADE) continue;
      const lamports = BigInt(Math.floor(size * LAMPORTS));
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: lamports,
        max_slippage_bps: 600,
      });
      const c = coinFor(cand.mint);
      c.entrySlot = batch.slot; // tentative; fill handler refines price
      c.exitWanted = false;
      freeCash -= size;
      slotsFree--;
    }
  }

  return orders;
}

await runBot({ onBatch });
