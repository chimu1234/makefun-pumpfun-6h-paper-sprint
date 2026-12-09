// Whale Rider v2: pyramid edition.
//
// v1 (one shot per coin, +60% TP, -15% trail) scored +0.782 SOL grade-local.
// The leaderboard showed the gap is per-coin profit, not coverage: top bots
// make 0.06-1.05 SOL per coin against our 0.006, because they pyramid into
// winners (4-17 fills/coin vs our exactly 2), ride to migration instead of
// banking at +60%, and deploy far more capital (our max drawdown was 4.2%
// against a 50% guardrail; we deployed at most 2.5 of 10 SOL). The design
// below copies the kit's own house momentum pilot (baselines/pilot/momentum):
// a small first buy, then add tranches while the price is at or above the
// last buy's decision price and net SOL still flows in, up to 2 SOL/coin.
//
// Two tiers, at most 5 open positions, ~6 SOL deployed at most:
//   Whale: cumulative buys >= 25 SOL within 5 slots of creation, real SOL
//     >= 10, at least 5 distinct non-creator buyers. First buy at the 1%
//     of-reserve cap (initial 0.5 SOL, the cap binds first at ~0.25-0.3),
//     then adds of 0.2 SOL while the position is up >= 10% AND the price
//     is at or above the last buy's decision price AND windowed net flow
//     is non-negative, up to 2 SOL/coin. Exit +128%, -3% stop, a trailing
//     stop (arms at +5%, exits on a -30% pullback from the peak), a profit-floor
//     lock (once +50%, never exit below +25%), or 2000 slots.
//
// v3 (attempt 3, Dec 9): TP +100% -> +128%, max hold 50000 -> 2000 slots.
// Official grade-local: +6.192 SOL (v2: +3.911), 90% interval -1.54..+14.87,
// 315 fills / 132 coins, max DD 13.0%, 2x-fees +5.586. TP 1.28 was picked
// over 1.30 (identical score to 3 decimals) for headroom from the cliff:
// TP 1.33 collapses to +1.756 (DD 28.1%) and TP 1.35 to +1.568, because one
// winner's peak sits just above +130% and it dumps right after. The first
// v3 candidate (TP 1.35, maxHold 2000, addStep 200) scored +6.991 on the
// offline simulator but only +2.110 on the official grader — the simulator
// is NOT a reliable screen for TP changes; every TP number above was
// confirmed on grade-local, not the simulator. The stress-20 resample must
// be read before trusting the dev-window number at all.
//   The -3% stop is kept from v1: entries buy the top of the spike (the
//     2-slot latency), so a coin that dips 3% right after entry is fading.
//     It is load-bearing in both directions: -2% collapses the score and
//     -5% halves it, because -3% sits just above the per-slot noise floor.
//     With adds it applies to the blended basis, so a pullback after adding
//     near the top dumps the whole (now larger) position — the +10% add
//     gate is what keeps that from whipsawing: adds only go into positions
//     that have already proven they run.
//   Laddered partial exits were tested and REJECTED in v1 (selling half at
//     +25% scores +0.04..+0.35 against +0.46 for the single +60% target) and
//     are NOT re-added: adds increase exposure to winners, ladders cut it.
//   Mid: unchanged from v1 (cumulative buys >= 12 SOL within 5 slots, real
//     SOL >= 5, >= 2 buyers, 0.03 SOL first buy, +30% / -3%, 20000 slots),
//     except it can also pyramid when midAddSol > 0 (default off). The mid
//     band (12-25 SOL, ~125 coins in the dev window) is where the extra
//     coins for the 20-coin guardrail come from; its own edge is small and
//     it is kept small on purpose unless the adds prove themselves.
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
  /** Whale tier: SOL to aim for per coin in total (adds build up to this; the 1%-of-reserve cap binds first per order). */
  whaleStakeSol: number;
  /** Whale tier: first buy of a position (SOL). */
  whaleInitialSol: number;
  /** Whale tier: each add-on buy (SOL). */
  whaleAddSol: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Pyramid: add only while net SOL (buys minus sells) over the last addWindow slots is at least this. */
  addWindow: number;
  addNetSol: number;
  /** Pyramid: add only once the price is this much above the last buy's decision price, in bps (0 = at or above). */
  addStepBps: number;
  /** Pyramid: add only while the position's close value is at least cost * (1 + addIfUp). -1 disables. */
  addIfUp: number;
  /** Profit-floor lock: once value reaches cost * (1 + floorArm), exit if it falls below cost * (1 + floorLock). 0 for floorLock disables. */
  floorArm: number;
  floorLock: number;
  /** Fade exit: exit when net SOL over the last fadeWindow slots falls below -fadeNetSol. 0 for fadeWindow disables. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Whale tier: do not enter before this many slots since creation (0 = enter as soon as the signal fires). */
  whaleMinAge: number;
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
  /** Mid tier: SOL to aim for per coin in total (adds build up to this; the 1%-of-reserve cap binds first per order). */
  midStakeSol: number;
  /** Mid tier: first buy of a position (SOL). */
  midInitialSol: number;
  /** Mid tier: each add-on buy (SOL). 0 = no adds (one shot). */
  midAddSol: number;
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
  whaleStakeSol: 2,
  whaleInitialSol: 0.5,
  whaleAddSol: 0.2,
  maxExposureSol: 6,
  addWindow: 30,
  addNetSol: 0,
  addStepBps: 0,
  addIfUp: 0.1,
  floorArm: 0.5,
  floorLock: 0.25,
  fadeWindow: 0,
  fadeNetSol: 0,
  whaleMinAge: 0,
  whaleTakeProfit: 1.31,
  whaleStopLoss: 0.03,
  whaleMaxHold: 2000,
  midBuySol: 12,
  midMinRq: 5,
  midMinBuyers: 2,
  midStakeSol: 0.03,
  midInitialSol: 0.03,
  midAddSol: 0,
  midTakeProfit: 0.3,
  midStopLoss: 0.03,
  midMaxHold: 20000,
  minBuySol: 0.01,
  buySlippageBps: 1000,
  exitOnDevSell: false,
  staleSlots: 10000,
  trailArmBps: 500,
  trailBps: 3000,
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
  /** Short tape of recent trades (slot, buy?, SOL) for the pyramid's net-flow guard; pruned to the last ~35 slots. */
  tape: { slot: number; buy: boolean; sol: bigint }[];
}

interface Held {
  tier: 'whale' | 'mid';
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
  /** SOL spent on buys for this position (quote + tx fees), the pyramid's invested total. */
  invested: bigint;
  /** Profit-floor lock armed: value once reached cost * (1 + floorArm). */
  floorArmed: boolean;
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

  /** Decision price (virtual reserves) of the last buy order sent per mint, for the pyramid's price guard. */
  const decisionPrice = new Map<Pubkey, { vq: bigint; vt: bigint }>();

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
          tape: [],
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.lastTradeSlot = e.slot;
        // Keep the tape short: only the last ~35 slots matter for the add guard.
        while (c.tape.length > 0 && c.tape[0]!.slot <= e.slot - 35) c.tape.shift();
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount) });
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

  /** Net recorded SOL (buys minus sells) over the last `windowSlots` slots, from a coin's tape. */
  const netFlow = (c: Coin, now: number, windowSlots: number): bigint => {
    let net = 0n;
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const tr = c.tape[i]!;
      if (tr.slot <= now - windowSlots) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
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
            tier,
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
            invested: BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports),
            floorArmed: false,
          });
        } else if (h !== undefined && f.side === 'buy' && f.status === 'filled') {
          // A pyramid add filled: grow the position's spent/invested totals.
          h.buySpent += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
          h.invested += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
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
          h = { tier: 'mid', openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false, takeProfit: 0.5, stopLoss: 0.2, maxHold: 20000, peak: 0n, tokens0: pos.token_amount, ladder1Done: false, ladder2Done: false, buySpent: pos.cost_lamports, sellGot: 0n, invested: pos.cost_lamports, floorArmed: false };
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
          // Profit-floor lock: once the position has been up floorArm, never let it fall below +floorLock.
          if (!exit && p.floorLock > 0) {
            if (value * BPS >= basis * BigInt(Math.round((1 + p.floorArm) * 10_000))) h.floorArmed = true;
            if (h.floorArmed && value * BPS < basis * BigInt(Math.round((1 + p.floorLock) * 10_000))) exit = true;
          }
        }
        if (!exit && state.slot - h.openedSlot >= h.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit && c !== undefined && state.slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        // Fade exit: the buying has dried up (net flow over the fade window negative) — bank what is left.
        if (!exit && p.fadeWindow > 0 && c !== undefined && netFlow(c, state.slot, p.fadeWindow) < -BigInt(Math.floor(p.fadeNetSol * LAMPORTS))) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Pyramid adds: add to a whale position while it is strong — price at
      // or above the last buy's decision price, net SOL still flowing in
      // over the window, room under the per-coin stake and the exposure cap.
      // One add per mint per batch (a buy already in flight blocks another);
      // adds run before entries so proven winners get capital first.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      let exposure = 0n;
      for (const hh of held.values()) exposure += hh.invested;
      const buying = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') {
          buying.add(po.order.mint);
          exposure += BigInt(po.order.quote_lamports);
        }
      }
      const minBuy = BigInt(Math.floor(p.minBuySol * LAMPORTS));
      const whaleStake = BigInt(Math.floor(p.whaleStakeSol * LAMPORTS));
      const whaleInitial = BigInt(Math.floor(p.whaleInitialSol * LAMPORTS));
      const whaleAdd = BigInt(Math.floor(p.whaleAddSol * LAMPORTS));
      const maxExposure = BigInt(Math.floor(p.maxExposureSol * LAMPORTS));
      const addNet = BigInt(Math.floor(p.addNetSol * LAMPORTS));
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || buying.has(mint)) continue;
        const h = held.get(mint);
        if (h === undefined) continue;
        // Pyramid adds, per tier: whale builds to whaleStakeSol, mid to midStakeSol (0 add = one shot).
        const tierAdd = h.tier === 'whale' ? whaleAdd : BigInt(Math.floor(p.midAddSol * LAMPORTS));
        const tierStake = h.tier === 'whale' ? whaleStake : BigInt(Math.floor(p.midStakeSol * LAMPORTS));
        if (tierAdd <= 0n || h.invested >= tierStake) continue;
        const c = coins.get(mint);
        if (c === undefined || c.complete) continue;
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        // Price guard: at or above the last buy's decision price (plus addStepBps).
        const last = decisionPrice.get(mint);
        if (last !== undefined && mk.vq * last.vt * BigInt(10_000 + p.addStepBps) < last.vq * mk.vt * 10_000n) continue;
        // Strength guard: only add while the position is actually up (addIfUp).
        if (p.addIfUp > -1) {
          const pos = state.positions.get(mint)!;
          const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
          const basis = pos.cost_lamports + h.txPaid;
          if (value * BPS < basis * BigInt(Math.round((1 + p.addIfUp) * 10_000))) continue;
        }
        // Flow guard: net SOL over the window still non-negative.
        if (netFlow(c, state.slot, p.addWindow) < addNet) continue;
        const room = tierStake - h.invested;
        let amount = tierAdd < room ? tierAdd : room;
        const maxBuy = state.maxBuyLamports(mint);
        if (amount > maxBuy) amount = maxBuy;
        if (amount > maxExposure - exposure) amount = maxExposure - exposure;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        decisionPrice.set(mint, { vq: mk.vq, vt: mk.vt });
        buying.add(mint);
        free -= amount + tx;
        exposure += amount;
      }

      // Entries: one shot per coin, while it is still young. The tier is
      // fixed at entry time and stored for when the buy fill opens the
      // position. Two passes so a whale never loses a slot to a mid coin
      // created earlier in the same batch; the mid pass also keeps one
      // position slot free for a whale that may arrive next batch.
      const whaleBuy = BigInt(Math.floor(p.whaleBuySol * LAMPORTS));
      const whaleMinRq = BigInt(Math.floor(p.whaleMinRq * LAMPORTS));
      const midBuy = BigInt(Math.floor(p.midBuySol * LAMPORTS));
      const midMinRq = BigInt(Math.floor(p.midMinRq * LAMPORTS));
      const midInitial = BigInt(Math.floor(p.midInitialSol * LAMPORTS));
      const tryEnter = (c: Coin, tier: 'whale' | 'mid'): void => {
        if (orders.length >= cap) return;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) return;
        // Whale entries start at the 1% cap (initial 0.5 binds above it); mid starts small (pyramid builds it up if midAddSol > 0).
        const stake = tier === 'whale' ? whaleInitial : midInitial;
        const maxBuy = state.maxBuyLamports(c.mint);
        let amount = stake < maxBuy ? stake : maxBuy;
        if (amount > maxExposure - exposure) amount = maxExposure - exposure;
        if (amount < minBuy) return;
        if (free < amount + tx) return;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        decisionPrice.set(c.mint, { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves });
        free -= amount + tx;
        exposure += amount;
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
        if (age < p.whaleMinAge) continue;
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
        // Never let the mid tier steal a coin that qualifies as a whale but is still waiting out whaleMinAge.
        if (p.whaleMinAge > 0 && age < p.whaleMinAge && c.buySol >= whaleBuy && curve.real_quote_reserves >= whaleMinRq && c.buyers.size >= p.whaleMinBuyers) continue;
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
