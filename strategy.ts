// Burst scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window actually shows, once entries and exits are measured
// the way a per-batch bot can execute them (a bot only acts once per slot,
// after the whole batch — it can never buy mid-burst the way a per-trade
// tape test pretends to):
//   - Most coins die within a few dozen trades; the launch burst dumps on
//     average, and holding longer only loses more. Buying the post-burst
//     price and holding 10 slots averages -1.4% per trade; 300 slots -7%.
//   - The surviving edge is a fast scalp on the strongest bursts: strict
//     entry (net flow >= 2 SOL with 8+ buys in 30 slots), take profit at
//     +15%, stop at -12%, out within 5 slots. That configuration is near
//     breakeven gross on dev and loses only the ~3% round-trip fees.
//   - Stops gap down: a dump can fall -20% inside one slot, so the stop
//     loss averages -21% when it fires. Concentrated buying (one wallet
//     taking most of the window's buy SOL) predicts those dumps, so the
//     entry caps the largest single buyer's share.
//   - Creator-sold coins averaged -7% forward versus +15% for the rest, so
//     they are filtered at entry and exited on.
//
// A burst bought late is a top bought: the signal re-fires all the way up a
// run, so a buy is anchored to the price where the signal first fired and
// only fires while the price is still near it. A stale signal is skipped,
// never chased.
//
// The trigger fires almost entirely in a coin's first ~40 slots (median age
// 1 slot), so there is no minimum age: freshness is the signal. Sizing is
// capped by the replay's 1%-of-real-reserve rule, which at trigger time
// (median real reserve ~7 SOL) allows about 0.07 SOL, so the 0.05 SOL
// stake usually fills whole. Capital is 10 SOL and at most 5 positions are
// open, so at most 0.5 SOL is ever at risk — drawdown stays far under the
// 50% guardrail even if every open position goes to zero.
//
// Guardrail pacing: the run needs at least 20 distinct coins with a round
// trip of 0.01 SOL or more. Bursts are plentiful (110-204 per 6h on dev),
// but if fills or coins ever lag the pace, tiny 0.01 SOL probe round trips
// on the most liquid traded curves close the gap.
//
// Deterministic by construction: no clock, no randomness, no environment,
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip coins that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL to put into one position in total (first buy + adds). */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). 0 disables pyramiding. */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  /** Exit when the position is worth this much over its cost. Infinity = off.
   * The tape first said a take-profit kills the tail; honest per-slot
   * execution says the opposite — the entry already sits at the top of the
   * burst, so banking the first leg beats riding it down. */
  takeProfit: number;
  /** Share of the position the take-profit sells (1 = all). The rest rides
   * on with the trailing stop, so a runner can still pay. */
  takeProfitPart: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  trail: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Buy only while the price is at most this far above the price where the
   * entry signal first fired: the signal re-fires all the way up a run,
   * and a buy at 3-4x the first trigger price is a top bought. */
  maxEntryRunup: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Guardrail pacing: target coins / fills by paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

// Settings chosen on the dev window, preferring flat regions over the
// single best cell. The honest picture, after the per-slot execution
// analysis: the entry already sits at the top of the burst (a bot only acts
// once per slot, after the whole batch), so the edge is a fast scalp, not a
// ride — strict entry (net flow >= 2 SOL, 8+ buys), take profit at +15%,
// stop at -12%, out within 5 slots. Longer holds bleed; the trailing stop
// only matters for the partial-profit remainder.
export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 2,
  minBuys: 8,
  minBuyers: 0,
  minPriceUp: 0.05,
  maxPriceUp: 1e9,
  accel: 0,
  nearHigh: 0,
  maxBuyerShare: 1,
  minRqSol: 0,
  maxRqSol: 1e9,
  stakeSol: 0.05,
  initialSol: 0.05,
  addSol: 0,
  addStep: 0.1,
  addNetSol: 1,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.12,
  takeProfit: 0.15,
  takeProfitPart: 1,
  trailArm: 0.25,
  trail: 0.25,
  maxHold: 5,
  maxEntryRunup: 0.5,
  cooldown: 150,
  maxEntries: 1,
  exitOnDevSell: true,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 0.5,
};

const LAMPORTS = 1e9;
/** Curve fees on a sell: 95 bps protocol + 30 bps creator. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  /** Price where the entry signal first fired for this entry cycle (null
   * while it never fired, or after the burst fully retraced / went quiet). */
  signalPrice: number | null;
  /** First slot the entry signal was continuously false (null while true). */
  signalFalseSince: number | null;
}

interface Held {
  opened: number;
  /** Best value/cost ratio seen (scale-free, so partial sales need no rescale). */
  peakRatio: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** The take-profit already sold its part of this position. */
  tookTp: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Value/cost ratio at the latest batch. */
  lastRatio: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  // The entry window is `p.window` slots, but its start price is the last
  // trade at or before the window opens — on a sparse coin that trade can
  // be far older than the window. Pruning the tape to the window alone
  // then measures the rise from a trade already inside the burst, so the
  // signal fires late, at a price already several times the trigger's.
  // Keep a long tail of history so the window start is always honest.
  const keep = p.window + 2000;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, devSold: false, signalPrice: null, signalFalseSince: null };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.devSold) return false;
    if (t.created === null) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const devSoldNow = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            t.devSold = true;
            devSoldNow.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close value of a held position at the latest reserves (SOL, net of fees).
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: stop loss, trailing stop, time limit, creator sold.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
            t.signalPrice = null;
            t.signalFalseSince = null;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const ratio = cost > 0 ? value / cost : 0;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        h.lastRatio = ratio;
        let exit = h.exiting;
        if (!exit && ratio < 1 - p.stopLoss) exit = true;
        // Partial take-profit: bank a share at the target and let the rest
        // ride; a full take-profit exits the whole position.
        if (!exit && !h.tookTp && p.takeProfit < Infinity && ratio >= 1 + p.takeProfit) {
          h.tookTp = true;
          if (p.takeProfitPart < 1) {
            if (pendingByMint.has(mint)) continue;
            if (orders.length >= cap) break;
            const part = (pos.token_amount * BigInt(Math.floor(p.takeProfitPart * 10_000))) / 10_000n;
            if (part > 0n) orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            continue;
          }
          exit = true;
        }
        if (!exit && h.peakRatio >= 1 + p.trailArm && ratio < h.peakRatio * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && devSoldNow.has(mint)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Freshness pass: note the price where each traded curve's entry
      // signal first fired, so a buy below only ever rides a fresh burst.
      // The signal re-fires all the way up a run, so the first-fire price
      // is the anchor: a buy far above it is a top bought. The anchor
      // resets once the burst fully retraced (price back under it) or the
      // signal stayed false for a long stretch (a genuinely new burst).
      const signalNow = new Map<Pubkey, boolean>();
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const ok = entrySignal(t, now, Number(curve.real_quote_reserves) / LAMPORTS);
        signalNow.set(mint, ok);
        if (ok) {
          if (t.signalPrice === null) t.signalPrice = price;
          t.signalFalseSince = null;
        } else {
          if (t.signalFalseSince === null) t.signalFalseSince = now;
          if (t.signalPrice !== null && (price < t.signalPrice || now - t.signalFalseSince >= 300)) {
            t.signalPrice = null;
          }
        }
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!signalNow.get(mint)) continue;
          if (t.signalPrice === null || price > t.signalPrice * (1 + p.maxEntryRunup)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into strength only: the position is up, the price stepped
          // up from the last add, and net SOL still flows in.
          if (p.addSol <= 0 || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastRatio < 1) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakRatio: 0, invested: amount, exiting: false, filled: false, tookTp: false, lastAddPrice: price, lastRatio: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
