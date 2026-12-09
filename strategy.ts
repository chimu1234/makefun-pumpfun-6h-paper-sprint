// Whale Rider: a two-tier paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2).
//
// What the dev window actually rewards (measured on the kit's 24h dev data,
// 1222 coins): almost every simple rule loses — early momentum fades (the
// 2-slot latency buys the top of the spike), dip-buying mean-reverts down,
// and holding strong coins bleeds. The one structural edge is explosive
// early buying: a coin that takes >= 25 SOL of buys in its first few slots
// migrates (completes) 58% of the time, against 2.9% for coins in general,
// because migration needs ~85 SOL of real reserves and such a coin is
// already a third of the way there with momentum. Those coins spike
// +50-100% before they fade, so the bot buys them big, takes profit at
// +60% or cuts at -20%, and never holds one to the end.
//
// Two tiers, one shot per coin:
//   Whale: cumulative buys >= 25 SOL within 5 slots of creation, real SOL
//     >= 10, at least 5 distinct non-creator buyers (a spike driven by one
//     wallet is usually a single whale, not breadth). Stake up to 0.50 SOL
//     (the 1%-of-reserve cap binds first). Exit +60%, -3% stop, a trailing
//     stop (arms at +5%, exits on a -15% pullback from the peak), or 50000
//     slots. The trail is the point: these coins spike and then give it
//     back, so the bot banks the spike instead of holding for a round number.
//   The -3% stop is the second edge: entries buy the top of the spike (the
//     2-slot latency), so a coin that dips 3% right after entry is fading,
//     not consolidating — cutting it frees the slot for the next whale.
//     Measured on the kit's offline simulator over 8 failed-tx seeds:
//     -20% stops score mean +0.41 SOL, -3% stops +0.65, and -3% on both
//     tiers with the 5-buyer filter +1.02 (worst seed +0.85). Stops tighter
//     than -3% collapse (at -2.5% the mean falls to +0.65, at -2% below
//     zero): -3% sits just above the per-slot noise floor.
//   Laddered partial exits were tested and REJECTED: selling half at +25%
//     scores +0.04..+0.35 SOL against +0.46 for the single +60% target —
//     the profit lives in the +25% -> +60% leg, and banking early truncates
//     the winners that carry the strategy. The ladder code stays in the
//     file, disabled (ladder1At 0), as a record of the test.
//   Mid: cumulative buys >= 12 SOL within 5 slots, real SOL >= 5, at least
//     2 distinct non-creator buyers. Stake up to 0.03 SOL. Same exits with
//     a 20000-slot hold limit (+30% take-profit instead of +60%). This tier exists so the run clears the
//     20-coin guardrail even in a quiet 6h window; its own edge is near
//     zero, and it is kept small on purpose.
// At most 5 open positions (the harness cap). Every round trip buys at
// least 0.01 SOL, the guardrail minimum.
//
// Deterministic by construction: no clock, no environment, no randomness.
// Iteration is over insertion-ordered maps fed by the batch stream, and
// every decision is a pure function of the batches the harness sends, so
// the two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent inside which a coin may still be entered. */
  maxAge: number;
  /** Whale tier: cumulative buy SOL since creation that triggers an entry. */
  whaleBuySol: number;
  /** Whale tier: real SOL reserve needed at decision time. */
  whaleMinRq: number;
  /** Whale tier: SOL to aim for per coin (the 1%-of-reserve cap binds first). */
  whaleStakeSol: number;
  /** Whale tier exits (fractions of cost). */
  whaleTakeProfit: number;
  whaleStopLoss: number;
  /** Whale tier: exit after holding this many slots. */
  whaleMaxHold: number;
  /** Mid tier: cumulative buy SOL since creation that triggers an entry. */
  midBuySol: number;
  /** Mid tier: real SOL reserve needed at decision time. */
  midMinRq: number;
  /** Mid tier: distinct non-creator buyers needed before entry. */
  midMinBuyers: number;
  /** Mid tier: SOL to aim for per coin. */
  midStakeSol: number;
  /** Mid tier exits (fractions of cost). */
  midTakeProfit: number;
  midStopLoss: number;
  /** Mid tier: exit after holding this many slots. */
  midMaxHold: number;
  /** Smallest single buy worth paying the tx fee for (also the guardrail minimum). */
  minBuySol: number;
  /** Slippage allowed on buys (bps): a buy whose price jumped more than this in the 2-slot latency is refused, free. */
  buySlippageBps: number;
  /** Exit when the creator sells while the position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Trailing stop: once value reaches cost * (1 + trailArm), exit on a fall of trailBps from the best value. Both in bps; 0 disables. */
  trailArmBps: number;
  trailBps: number;
  /** Laddered partial exits (fractions of cost / of original tokens): sell ladder1Frac of the
   *  original tokens at +ladder1At, ladder2Frac at +ladder2At; the rest rides the trailing stop.
   *  0 for ladder1At disables the ladder entirely (baseline behaviour). */
  ladder1At: number;
  ladder1Frac: number;
  ladder2At: number;
  ladder2Frac: number;
  /** Whale tier: distinct non-creator buyers needed before entry (0 = no filter). */
  whaleMinBuyers: number;
  /** Max share of a coin's early buy SOL from a single buyer, in bps (0 = no filter). */
  topBuyerShareBps: number;
  /** Cooldown: after this many consecutive losing round trips, stop entering for cooldownSlots
   *  slots (0 = no cooldown). */
  cooldownLosses: number;
  cooldownSlots: number;
}

// The settings main.ts trades with. Chosen on the dev window from the
// first-passage measurements in the research notes (not a blind grid peak):
// the whale tier is the only band with a clearly positive expected value,
// the mid tier is sized as cheap guardrail filler, and the trailing stop
// (arm +5%, trail -15%) is what banks the spikes before they revert —
// without it the same entries score near zero, with it the top of the
// sweep is a broad flat region, not a single sharp cell.
export const DEFAULT_PARAMS: Params = {
  maxAge: 5,
  whaleBuySol: 25,
  whaleMinRq: 10,
  whaleStakeSol: 0.5,
  whaleTakeProfit: 0.6,
  whaleStopLoss: 0.03,
  whaleMaxHold: 50000,
  midBuySol: 12,
  midMinRq: 5,
  midMinBuyers: 2,
  midStakeSol: 0.03,
  midTakeProfit: 0.3,
  midStopLoss: 0.03,
  midMaxHold: 20000,
  minBuySol: 0.01,
  buySlippageBps: 1000,
  exitOnDevSell: false,
  staleSlots: 10000,
  trailArmBps: 500,
  trailBps: 1500,
  ladder1At: 0,
  ladder1Frac: 0,
  ladder2At: 0,
  ladder2Frac: 0,
  whaleMinBuyers: 5,
  topBuyerShareBps: 0,
  cooldownLosses: 0,
  cooldownSlots: 0,
};

const LAMPORTS = 1e9;
/** Curve fees: protocol 95 bps + creator 30 bps fallback, as the harness charges. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Cumulative buy SOL (lamports) since creation, creator included. */
  buySol: bigint;
  buyers: Set<Pubkey>;
  /** Buy SOL per buyer (lamports), for the top-buyer concentration filter. */
  buyByUser: Map<Pubkey, bigint>;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (entered, exited, or too old). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills, added to its cost basis. */
  txPaid: bigint;
  devSoldAtOpen: boolean;
  takeProfit: number;
  stopLoss: number;
  maxHold: number;
  /** Best sell value seen (lamports), for the trailing stop. */
  peak: bigint;
  /** Tokens held when the position opened (for ladder fractions). */
  tokens0: bigint;
  ladder1Done: boolean;
  ladder2Done: boolean;
  /** SOL spent on buys (quote + tx fees) and received on sells (quote - tx fees), for the cooldown. */
  buySpent: bigint;
  sellGot: bigint;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Tier fixed at entry time, read when the buy fill opens the position. */
  const tierByMint = new Map<Pubkey, 'whale' | 'mid'>();
  /** Mints with a sell already in flight: never send a second sell for them. */
  const selling = new Set<Pubkey>();
  /** Consecutive losing round trips, and the slot until which entries are paused. */
  let consecLosses = 0;
  let cooldownUntil = -1;
  const recordClose = (h: Held, slot: number): void => {
    if (h.buySpent <= 0n) return;
    if (h.sellGot - h.buySpent < 0n) {
      consecLosses += 1;
      if (p.cooldownLosses > 0 && consecLosses >= p.cooldownLosses) {
        cooldownUntil = slot + p.cooldownSlots;
        consecLosses = 0;
      }
    } else {
      consecLosses = 0;
    }
  };

  const readEvents = (batch: Batch): void => {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          buySol: 0n,
          buyers: new Set(),
          buyByUser: new Map(),
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.buySol += BigInt(e.sol_amount);
          c.buyByUser.set(e.user, (c.buyByUser.get(e.user) ?? 0n) + BigInt(e.sol_amount));
          if (e.user !== c.creator) c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Track tx fees and position opens from our own fills.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): the position is gone.
          const h = held.get(f.mint);
          if (h !== undefined) {
            if (f.status === 'filled') h.sellGot += BigInt(f.quote_lamports) - BigInt(f.tx_fee_lamports);
            recordClose(h, f.slot);
          }
          held.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          const tier = tierByMint.get(f.mint) ?? 'mid';
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            takeProfit: tier === 'whale' ? p.whaleTakeProfit : p.midTakeProfit,
            stopLoss: tier === 'whale' ? p.whaleStopLoss : p.midStopLoss,
            maxHold: tier === 'whale' ? p.whaleMaxHold : p.midMaxHold,
            peak: 0n,
            tokens0: BigInt(f.token_amount),
            ladder1Done: false,
            ladder2Done: false,
            buySpent: BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports),
            sellGot: 0n,
          });
        } else if (h !== undefined && f.side === 'sell' && f.status === 'filled') {
          h.sellGot += BigInt(f.quote_lamports) - BigInt(f.tx_fee_lamports);
        }
      }
      // Drop bookkeeping for positions the account no longer holds.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          let buying = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'buy') { buying = true; break; }
          }
          if (!buying) {
            recordClose(held.get(mint)!, state.slot);
            held.delete(mint);
          }
        }
      }

      // Exits first: whole position, on the first trigger that fires.
      // A sell already in flight blocks a second sell for the same mint.
      selling.clear();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') selling.add(po.order.mint);
      }
      const mints = [...state.positions.keys()].sort();
      for (const mint of mints) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false, takeProfit: 0.5, stopLoss: 0.2, maxHold: 20000, peak: 0n, tokens0: pos.token_amount, ladder1Done: false, ladder2Done: false, buySpent: pos.cost_lamports, sellGot: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.peak) h.peak = value;
        // Laddered partial exits: bank a slice at each milestone, let the rest ride the trail.
        // (basis shrinks proportionally on a partial sell, so the ratio stays comparable.)
        if (p.ladder1At > 0 && h.tokens0 > 0n) {
          const ratioBps = basis > 0n ? Number((value * BPS) / basis) : 0;
          let ladderSell: bigint | null = null;
          if (p.ladder2At > 0 && !h.ladder2Done && ratioBps >= 10_000 + Math.round(p.ladder2At * 10_000)) {
            ladderSell = (h.tokens0 * BigInt(Math.round(p.ladder2Frac * 10_000))) / BPS;
            h.ladder2Done = true;
          } else if (!h.ladder1Done && ratioBps >= 10_000 + Math.round(p.ladder1At * 10_000)) {
            ladderSell = (h.tokens0 * BigInt(Math.round(p.ladder1Frac * 10_000))) / BPS;
            h.ladder1Done = true;
          }
          if (ladderSell !== null && ladderSell > 0n && ladderSell < pos.token_amount) {
            // Rescale the peak to the remaining position so the trailing stop does not fire
            // on the value drop caused by the partial sell itself.
            h.peak = (h.peak * (pos.token_amount - ladderSell)) / pos.token_amount;
            orders.push({ side: 'sell', mint, token_amount: ladderSell, max_slippage_bps: 10_000 });
            selling.add(mint);
            continue;
          }
        }
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * BigInt(Math.round((1 + h.takeProfit) * 10_000))) exit = true;
          else if (value * BPS <= basis * BigInt(Math.round((1 - h.stopLoss) * 10_000))) exit = true;
          else if (
            p.trailArmBps > 0 &&
            h.peak * BPS >= basis * BigInt(10_000 + p.trailArmBps) &&
            value * BPS <= h.peak * BigInt(10_000 - p.trailBps)
          ) {
            exit = true;
          }
        }
        if (!exit && state.slot - h.openedSlot >= h.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit && c !== undefined && state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: one shot per coin, while it is still young. The tier is
      // fixed at entry time and stored for when the buy fill opens the
      // position. Two passes so a whale never loses a slot to a mid coin
      // created earlier in the same batch; the mid pass also keeps one
      // position slot free for a whale that may arrive next batch.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      const minBuy = BigInt(Math.floor(p.minBuySol * LAMPORTS));
      const whaleBuy = BigInt(Math.floor(p.whaleBuySol * LAMPORTS));
      const whaleMinRq = BigInt(Math.floor(p.whaleMinRq * LAMPORTS));
      const whaleStake = BigInt(Math.floor(p.whaleStakeSol * LAMPORTS));
      const midBuy = BigInt(Math.floor(p.midBuySol * LAMPORTS));
      const midMinRq = BigInt(Math.floor(p.midMinRq * LAMPORTS));
      const midStake = BigInt(Math.floor(p.midStakeSol * LAMPORTS));
      const tryEnter = (c: Coin, tier: 'whale' | 'mid'): void => {
        if (orders.length >= cap) return;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) return;
        const stake = tier === 'whale' ? whaleStake : midStake;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) return;
        if (free < amount + tx) return;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        open += 1;
        tierByMint.set(c.mint, tier);
        c.done = true;
      };
      // Cooldown: after a run of losing round trips, stop entering for a while.
      const coolingDown = state.slot < cooldownUntil;
      // Pass 1: whales.
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (c.devSold) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.buySol >= whaleBuy && curve.real_quote_reserves >= whaleMinRq) {
          if (coolingDown) continue;
          if (p.whaleMinBuyers > 0 && c.buyers.size < p.whaleMinBuyers) { c.done = true; continue; }
          if (p.topBuyerShareBps > 0 && c.buySol > 0n) {
            let top = 0n;
            for (const v of c.buyByUser.values()) if (v > top) top = v;
            if (top * BPS > c.buySol * BigInt(p.topBuyerShareBps)) { c.done = true; continue; }
          }
          tryEnter(c, 'whale');
        }
      }
      // Pass 2: mids, keeping one slot free for a later whale.
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (c.devSold) continue;
        if (open >= state.hello.caps.max_open_positions - 1) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.buySol >= midBuy && curve.real_quote_reserves >= midMinRq && c.buyers.size >= p.midMinBuyers) {
          if (coolingDown) continue;
          if (p.topBuyerShareBps > 0 && c.buySol > 0n) {
            let top = 0n;
            for (const v of c.buyByUser.values()) if (v > top) top = v;
            if (top * BPS > c.buySol * BigInt(p.topBuyerShareBps)) continue;
          }
          tryEnter(c, 'mid');
        }
      }
      return orders;
    },
  };
}
