// Patient momentum bot for make.fun's pump.fun 6h paper replay.
//
// Paper rules that shape the strategy: 10 SOL of paper cash, at most 5
// open positions, each buy capped at 1% of the mint's real SOL reserve
// per batch, orders fill two slots after they are decided, and curve
// fees run about 1.25% per leg plus a small tx fee per order. A round
// trip must clear roughly 3% just to break even, so entries are picky
// and exits are quick.
//
// Entry, judged on mints that traded in the current batch:
//   - real reserve 15..60 SOL (cap allows a real stake, curve young);
//   - at least 15 trades from at least 10 distinct buyers, so one
//     wallet painting the tape cannot trigger a buy alone;
//   - price up 15%..60% versus ~300 slots ago -- momentum, not a
//     vertical blow-off -- and no more than 4x its first seen price;
//   - decayed buy flow at least 75% of total flow, net flow >= 2 SOL.
// Stake is at most 0.30 SOL and at most 92% of the per-batch cap.
//
// Exit, whole position in one sell: take profit +16%, stop loss -7%,
// trailing once the peak passed +10% and price gives back 8% of it,
// time stop at 700 slots if still under +6%, hard exit at 1500 slots,
// or sellers dominating decayed flow while the trade is not winning.
// After an exit the mint cools down for 600 slots.
//
// Guardrail: the run needs round trips in at least 20 distinct coins
// with buys of at least 0.01 SOL. If the window is well advanced and
// closed coins lag, entry rules relax in two steps and stakes shrink,
// so the bar is met without risking the stack.
//
// Pure function of the batches received: no clock, no random, no
// network, so both grading executions emit identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const RESERVE_MIN_SOL = 15;
const RESERVE_MAX_SOL = 60;
const TRADES_MIN = 15;
const BUYERS_MIN = 10;
const LOOKBACK_SLOTS = 300;
const MOMENTUM_FLOOR = 0.15;
const MOMENTUM_CEILING = 0.6;
const BUY_SHARE_MIN = 0.75;
const NET_FLOW_MIN_SOL = 2.0;
const FLOW_HALF_LIFE_SLOTS = 150;
const STAKE_MAX = 300_000_000n; // 0.30 SOL
const STAKE_MIN = 50_000_000n; // 0.05 SOL
const TAKE_PROFIT_RATIO = 1.16;
const STOP_LOSS_RATIO = 0.93;
const TRAIL_ARM_RATIO = 1.1;
const TRAIL_GIVEBACK = 0.92;
const TIME_STOP_SLOTS = 700;
const HARD_EXIT_SLOTS = 1500;
const COOLDOWN_SLOTS = 600;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface CoinState {
  firstPrice: number;
  tradeCount: number;
  buyers: Set<string>;
  samples: { slot: number; price: number }[];
  buyFlowSol: number;
  sellFlowSol: number;
  flowAsOfSlot: number;
  enteredAtSlot: number | null;
  peakRatio: number;
  cooldownUntilSlot: number;
}

const coinStates = new Map<string, CoinState>();
const closedMints = new Set<string>();
let runStartSlot: number | null = null;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function stateFor(mint: string, price: number): CoinState {
  let state = coinStates.get(mint);
  if (state === undefined) {
    state = {
      firstPrice: price,
      tradeCount: 0,
      buyers: new Set(),
      samples: [],
      buyFlowSol: 0,
      sellFlowSol: 0,
      flowAsOfSlot: 0,
      enteredAtSlot: null,
      peakRatio: 1,
      cooldownUntilSlot: 0,
    };
    coinStates.set(mint, state);
  }
  return state;
}

function decayFlows(state: CoinState, slot: number): void {
  const gap = slot - state.flowAsOfSlot;
  if (gap <= 0) return;
  const factor = Math.exp(-gap / FLOW_HALF_LIFE_SLOTS);
  state.buyFlowSol *= factor;
  state.sellFlowSol *= factor;
  state.flowAsOfSlot = slot;
}

/** Price change versus the last sample at or before slot-lookback. */
function momentumSince(state: CoinState, slot: number, price: number): number | null {
  const target = slot - LOOKBACK_SLOTS;
  let base: number | null = null;
  for (const sample of state.samples) {
    if (sample.slot > target) break;
    base = sample.price;
  }
  return base === null || base <= 0 ? null : price / base - 1;
}

await runBot({
  onBatch(state, batch) {
    if (runStartSlot === null) runStartSlot = batch.slot;
    const elapsedSlots = batch.slot - runStartSlot;
    const orders: OrderInput[] = [];
    const tradedThisBatch = new Set<string>();

    // Fold the batch's events into per-coin statistics.
    for (const event of batch.events) {
      // CompleteEvent carries no reserves: the curve migrated and the
      // harness closes any position in it, so there is nothing to fold.
      if (event.event === 'CompleteEvent') continue;
      const price = curvePrice(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      if (event.event === 'CreateEvent') {
        stateFor(event.mint, price);
      } else if (event.event === 'TradeEvent') {
        const coin = stateFor(event.mint, price);
        decayFlows(coin, event.slot);
        const volumeSol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        if (event.is_buy) {
          coin.buyFlowSol += volumeSol;
          coin.buyers.add(event.user);
        } else {
          coin.sellFlowSol += volumeSol;
        }
        coin.tradeCount += 1;
        coin.samples.push({ slot: event.slot, price });
        while (coin.samples.length > 2 && coin.samples[0].slot < batch.slot - 400) {
          coin.samples.shift();
        }
        tradedThisBatch.add(event.mint);
      }
    }

    // Fills tell us when entries actually landed and which coins have
    // completed a round trip toward the 20-coin guardrail.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const coin = coinStates.get(fill.mint);
      if (fill.side === 'buy' && coin !== undefined && coin.enteredAtSlot === null) {
        coin.enteredAtSlot = fill.slot;
        coin.peakRatio = 1;
      }
      if (fill.side === 'sell') {
        closedMints.add(fill.mint);
        if (coin !== undefined) {
          coin.enteredAtSlot = null;
          coin.cooldownUntilSlot = batch.slot + COOLDOWN_SLOTS;
        }
      }
    }

    const pendingMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
      if (pending.order.side === 'sell') pendingSellMints.add(pending.order.mint);
    }

    // Exits first: a freed position slot is worth more than an entry.
    for (const [mint, holding] of state.positions) {
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coinStates.get(mint);
      if (curve === undefined || curve.complete || coin === undefined) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const costPerToken = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (price <= 0 || costPerToken <= 0) continue;
      const ratio = price / costPerToken;
      if (ratio > coin.peakRatio) coin.peakRatio = ratio;
      const heldSlots = coin.enteredAtSlot === null ? 0 : batch.slot - coin.enteredAtSlot;
      decayFlows(coin, batch.slot);
      const flowTotal = coin.buyFlowSol + coin.sellFlowSol;
      const buyShare = flowTotal > 0 ? coin.buyFlowSol / flowTotal : 0.5;

      const exitNow =
        ratio >= TAKE_PROFIT_RATIO ||
        ratio <= STOP_LOSS_RATIO ||
        (coin.peakRatio >= TRAIL_ARM_RATIO && ratio <= coin.peakRatio * TRAIL_GIVEBACK) ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < 1.06) ||
        heldSlots >= HARD_EXIT_SLOTS ||
        (heldSlots >= 150 && buyShare < 0.35 && ratio < 1.02);
      if (exitNow && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // Entries: rank this batch's candidates, take the strongest that fit.
    // Two relaxation steps keep the 20-coin guardrail reachable late.
    const desperate = elapsedSlots > 60_000 && closedMints.size < 20;
    const relaxed = desperate || (elapsedSlots > 20_000 && closedMints.size < 10);
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    interface Candidate {
      mint: string;
      score: number;
      stake: bigint;
    }
    const candidates: Candidate[] = [];
    for (const mint of tradedThisBatch) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coinStates.get(mint);
      if (curve === undefined || coin === undefined || curve.complete) continue;
      if (batch.slot < coin.cooldownUntilSlot) continue;

      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const momentum = momentumSince(coin, batch.slot, price);
      decayFlows(coin, batch.slot);
      const flowTotal = coin.buyFlowSol + coin.sellFlowSol;
      const buyShare = flowTotal > 0 ? coin.buyFlowSol / flowTotal : 0;
      const netFlow = coin.buyFlowSol - coin.sellFlowSol;

      const reserveFloor = desperate ? 3 : relaxed ? 5 : RESERVE_MIN_SOL;
      const tradesFloor = desperate ? 4 : relaxed ? 6 : TRADES_MIN;
      const buyersFloor = desperate ? 3 : relaxed ? 4 : BUYERS_MIN;
      const momentumFloor = desperate ? -0.02 : relaxed ? 0.02 : MOMENTUM_FLOOR;
      const shareFloor = desperate ? 0.5 : relaxed ? 0.55 : BUY_SHARE_MIN;
      const flowFloor = desperate ? 0.2 : relaxed ? 0.4 : NET_FLOW_MIN_SOL;

      if (reserveSol < reserveFloor || reserveSol > RESERVE_MAX_SOL) continue;
      if (coin.tradeCount < tradesFloor || coin.buyers.size < buyersFloor) continue;
      if (momentum === null || momentum < momentumFloor || momentum > MOMENTUM_CEILING) continue;
      if (buyShare < shareFloor || netFlow < flowFloor) continue;
      if (coin.firstPrice > 0 && price / coin.firstPrice > 4) continue;

      const capStake = (state.maxBuyLamports(mint) * 92n) / 100n;
      const stakeCeiling = desperate ? 30_000_000n : STAKE_MAX;
      const stake = capStake < stakeCeiling ? capStake : stakeCeiling;
      if (stake < (desperate ? 15_000_000n : STAKE_MIN)) continue;

      const score = momentum * buyShare + Math.min(netFlow, 5) * 0.02;
      candidates.push({ mint, score, stake });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of candidates) {
      if (freeSlots <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCash < candidate.stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= candidate.stake + txFee;
      freeSlots -= 1;
    }

    return orders;
  },
});
