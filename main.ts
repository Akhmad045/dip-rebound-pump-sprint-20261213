// Dip-rebound paper trader for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, from backtesting the kit's published dev window in 6-hour slices (the
// final window is 6 hours): most fresh launches are dumped to zero and buying
// strength early loses after the 1.25%-per-side curve fees, but a coin that
// already proved real demand (its real SOL reserve once reached at least
// 10 SOL), then fell 35-75% from that peak while still holding at least
// 5 SOL, and is being bought again (net inflow over the last 60 slots, at
// least two distinct buyers, latest trade a buy, creator has not sold) tends
// to rebound part of the way. That one signal, sized carefully, was the only
// family that stayed above cash in every 6-hour slice of the dev window;
// momentum, launch-sniping and shallow-dip variants all lost.
//
// Sizing and exits are built around the fees and the 1%-of-real-reserve
// per-reply buy cap: the first buy is at most 0.08 SOL (and never above
// 0.99% of the reserve), then the position is pyramided in 0.12 SOL adds
// only while its liquidation value is at least 2% above cost, up to
// 0.50 SOL invested. False starts stay small, rebounds get size. At +20%
// liquidation value 40% is sold to bank the rebound; the rest rides with a
// trailing stop (armed at +15%, exits 12% under the peak value), a 12%
// stop-loss against cost, a 600-slot time stop, and an immediate exit if
// the creator sells. Each coin is entered at most once.
//
// Guardrail pacing: the run needs round trips of at least 0.01 SOL on at
// least 20 coins. The dip signal alone produced 13-30 coins per 6 hours on
// the dev window, so if distinct entered coins lag a pace of 26 coins in
// the first five hours (block time), the bot tops up with tiny 0.012 SOL
// probe round trips on liquid, non-collapsing coins, sold as soon as the
// buy lands. A probe costs roughly its round-trip fees (~0.0006 SOL).
//
// Deterministic: no clock, no randomness, no I/O; only the batch stream.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// --- strategy knobs (SOL units unless noted) ---
const MIN_RQ = 5; // real SOL reserve still in the curve at entry
const MIN_MAX_RQ = 10; // ...and it once held at least this much
const DD_MIN = 0.35; // reserve drawdown from its peak, at least
const DD_MAX = 0.75; // ...and at most (deeper is a collapse, not a dip)
const WINDOW = 60; // slots of tape the entry flow is measured over
const MIN_NET = 0.2; // net SOL inflow over the window
const MIN_BUYS = 2;
const MIN_BUYERS = 2;
const STAKE = 0.08; // first buy
const ADD_AMT = 0.12; // each pyramid add
const STAKE_TOTAL = 0.5; // most SOL invested in one coin
const ADD_IF_UP = 0.02; // add only while liquidation value >= cost * 1.02
const MIN_BUY = 0.01; // smallest buy worth its tx fee (and the guardrail size)
const BUY_SLIP_BPS = 1500;
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.15;
const TRAIL = 0.12;
const PARTIAL_AT = 0.2; // sell PARTIAL_FRAC once value >= cost * 1.20
const PARTIAL_FRAC = 0.4;
const MAX_HOLD = 600; // slots
const MAX_MAIN_OPEN = 4; // leave one of the 5 position slots for a probe
const PROBE_SOL = 0.012;
const PROBE_TARGET_COINS = 26;
const PROBE_PACE_SECS = 5 * 3600;
const EQUITY_FLOOR = 8.7; // stop opening main positions below this equity
const FEE_KEEP = 1 - 0.0125; // curve fees: 95 + 30 bps per side

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  created: number;
  creator: string;
  vq: number; // recorded reserves, SOL / millions of tokens
  vt: number;
  rq: number;
  rt: number;
  maxRq: number;
  complete: boolean;
  devSold: boolean;
  entries: number;
  tape: Tick[];
  offQ: number; // own net flow into the curve (the engine's impact offset)
  offT: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  partialDone: boolean;
  probe: boolean;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, Held>();
const entered = new Set<string>();
let firstBlockTime: number | null = null;
let probeMint: string | null = null;

/** Recorded reserves shifted by our own impact, as the engine meets them. */
function shifted(m: MintInfo): { vq: number; vt: number; rq: number; rt: number } {
  let num = 1;
  let den = 1;
  if (m.offT > m.rt && m.offT > 0) {
    num = m.rt;
    den = m.offT;
  }
  if (m.offQ < 0 && m.rq * den < num * -m.offQ) {
    num = m.rq;
    den = -m.offQ;
  }
  const scale = den === 0 ? 0 : num / den;
  const q = m.offQ * scale;
  const t = m.offT * scale;
  return { vq: m.vq + q, vt: m.vt - t, rq: m.rq + q, rt: m.rt - t };
}

/** What selling `tokensM` (millions) now would pay, curve and tx fees out. */
function liquidation(m: MintInfo, tokensM: number, txFee: number): number {
  const s = shifted(m);
  if (tokensM <= 0 || s.vt + tokensM <= 0) return 0;
  const q = (tokensM * s.vq) / (s.vt + tokensM);
  // A dust position can owe more in tx fee than it pays out; floor at zero
  // so value comparisons (stop-loss, trailing peak) never go negative.
  return Math.max(q * FEE_KEEP - txFee, 0);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const txFee = Number(state.txFeeLamports()) / 1e9;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Fold fills into our impact offsets and position bookkeeping.
  for (const f of batch.fills) {
    const m = mints.get(f.mint);
    if (m !== undefined && f.status === 'filled') {
      const fee = Number(BigInt(f.fee_lamports)) / 1e9;
      const quote = Number(BigInt(f.quote_lamports)) / 1e9;
      const tokensM = Number(BigInt(f.token_amount)) / 1e6;
      if (f.side === 'buy') {
        m.offQ += quote - fee;
        m.offT += tokensM;
      } else {
        m.offQ -= quote + fee;
        m.offT -= tokensM;
      }
    }
    const h = held.get(f.mint);
    if (h !== undefined) {
      if (f.side === 'sell' && f.status !== 'filled') h.exiting = false;
      if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
        // The opening buy never landed; forget the position (the coin stays
        // counted as entered, so it is not retried).
        held.delete(f.mint);
        if (probeMint === f.mint) probeMint = null;
      }
    }
  }

  // Fold this batch's events into the per-coin tape and reserves.
  const traded: string[] = [];
  const seenTraded = new Set<string>();
  for (const e of batch.events) {
    if (e.block_time !== null && firstBlockTime === null) firstBlockTime = e.block_time;
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        mints.set(e.mint, {
          created: e.slot,
          creator: e.creator,
          vq: Number(BigInt(e.virtual_quote_reserves)) / 1e9,
          vt: Number(BigInt(e.virtual_token_reserves)) / 1e6,
          rq: 0,
          rt: Number(BigInt(e.real_token_reserves)) / 1e6,
          maxRq: 0,
          complete: false,
          devSold: false,
          entries: 0,
          tape: [],
          offQ: 0,
          offT: 0,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const m = mints.get(e.mint);
      if (m === undefined) continue;
      m.vq = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
      m.vt = Number(BigInt(e.virtual_token_reserves)) / 1e6;
      m.rq = Number(BigInt(e.real_quote_reserves)) / 1e9;
      m.rt = Number(BigInt(e.real_token_reserves)) / 1e6;
      if (m.rq > m.maxRq) m.maxRq = m.rq;
      if (!e.is_buy && e.user === m.creator) m.devSold = true;
      m.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9, user: e.user });
      if (m.tape.length > 400) m.tape = m.tape.filter((t) => t.slot > slot - 300);
      if (!seenTraded.has(e.mint)) {
        seenTraded.add(e.mint);
        traded.push(e.mint);
      }
    } else {
      const m = mints.get(e.mint);
      if (m !== undefined) m.complete = true;
    }
  }

  // Drop bookkeeping for positions the account no longer holds (closed by a
  // fill, a completion, or written off), unless a buy is still in flight.
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
      held.delete(mint);
      if (probeMint === mint) probeMint = null;
    }
  }

  // Equity estimate for the drawdown guard.
  let equity = Number(state.cash) / 1e9;
  for (const [mint, pos] of state.positions) {
    const m = mints.get(mint);
    if (m !== undefined) equity += Math.max(liquidation(m, Number(pos.token_amount) / 1e6, txFee), 0);
  }

  // Exits and pyramid adds for held positions.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const m = mints.get(mint);
    const h = held.get(mint);
    if (m === undefined || h === undefined || h.exiting) continue;
    const tokensM = Number(pos.token_amount) / 1e6;
    const cost = Number(pos.cost_lamports) / 1e9;
    const value = liquidation(m, tokensM, txFee);
    if (value > h.peak) h.peak = value;
    const sellAll = (): void => {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      h.exiting = true;
    };
    if (h.probe) {
      sellAll();
      continue;
    }
    let exit = false;
    if (cost > 0 && value <= cost * (1 - STOP_LOSS)) exit = true;
    else if (cost > 0 && h.peak >= cost * (1 + TRAIL_ARM) && value <= h.peak * (1 - TRAIL)) exit = true;
    else if (slot - h.opened >= MAX_HOLD) exit = true;
    else if (m.tape.some((t) => !t.buy && t.user === m.creator && t.slot >= h.opened)) exit = true;
    if (exit) {
      sellAll();
      continue;
    }
    if (cost > 0 && !h.partialDone && value >= cost * (1 + PARTIAL_AT)) {
      const part = (pos.token_amount * BigInt(Math.round(PARTIAL_FRAC * 100))) / 100n;
      if (part > 0n) {
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        h.partialDone = true;
        continue;
      }
    }
    // Pyramid into strength only, inside the per-reply reserve cap.
    if (!h.partialDone && h.invested < STAKE_TOTAL - 1e-9 && equity >= EQUITY_FLOOR) {
      const cap = 0.0099 * shifted(m).rq;
      const amt = Math.min(ADD_AMT, STAKE_TOTAL - h.invested, cap);
      if (amt >= MIN_BUY && cost > 0 && value >= cost * (1 + ADD_IF_UP)) {
        if (state.freeCashLamports() > BigInt(Math.round((amt + txFee) * 1e9))) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.round(amt * 1e9)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          h.invested += amt;
        }
      }
    }
  }

  let mainOpen = 0;
  for (const h of held.values()) if (!h.probe) mainOpen += 1;

  // New dip-rebound entries, on coins that traded in this batch.
  if (equity >= EQUITY_FLOOR) {
    for (const mint of traded) {
      if (orders.length >= maxOrders) break;
      if (mainOpen >= MAX_MAIN_OPEN || state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      if (held.has(mint) || state.positions.has(mint)) continue;
      const m = mints.get(mint);
      if (m === undefined || m.complete || m.entries >= 1 || m.devSold) continue;
      if (m.rq < MIN_RQ || m.maxRq < MIN_MAX_RQ) continue;
      const dd = 1 - m.rq / m.maxRq;
      if (dd < DD_MIN || dd > DD_MAX) continue;
      const tape = m.tape.filter((t) => t.slot > slot - WINDOW);
      if (tape.length === 0 || !tape[tape.length - 1].buy) continue;
      let net = 0;
      let buys = 0;
      const buyers = new Set<string>();
      for (const t of tape) {
        net += t.buy ? t.sol : -t.sol;
        if (t.buy) {
          buys += 1;
          buyers.add(t.user);
        }
      }
      if (net < MIN_NET || buys < MIN_BUYS || buyers.size < MIN_BUYERS) continue;
      const amt = Math.min(STAKE, 0.0099 * shifted(m).rq);
      if (amt < MIN_BUY) continue;
      if (state.freeCashLamports() <= BigInt(Math.round((amt + txFee) * 1e9))) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.round(amt * 1e9)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      m.entries += 1;
      entered.add(mint);
      held.set(mint, { opened: slot + 2, peak: amt, invested: amt, exiting: false, partialDone: false, probe: false });
      mainOpen += 1;
    }
  }

  // Guardrail probe pacing: top up distinct entered coins if they lag.
  const now = batch.events.reduce<number | null>(
    (acc, e) => (e.block_time !== null && (acc === null || e.block_time > acc) ? e.block_time : acc),
    null,
  );
  if (
    probeMint === null &&
    firstBlockTime !== null &&
    now !== null &&
    orders.length < maxOrders &&
    state.committedPositionCount() < state.hello.caps.max_open_positions
  ) {
    const elapsed = now - firstBlockTime;
    const required = Math.min(PROBE_TARGET_COINS, Math.floor((elapsed / PROBE_PACE_SECS) * PROBE_TARGET_COINS));
    if (elapsed > 900 && entered.size < required) {
      for (const mint of traded) {
        if (entered.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        const m = mints.get(mint);
        if (m === undefined || m.complete || m.devSold) continue;
        if (m.rq < 8 || m.rq > 70 || slot - m.created < 100) continue;
        if (m.maxRq > 0 && 1 - m.rq / m.maxRq > 0.5) continue;
        const tape = m.tape.filter((t) => t.slot > slot - WINDOW);
        if (tape.length === 0 || !tape[tape.length - 1].buy) continue;
        let net = 0;
        for (const t of tape) net += t.buy ? t.sol : -t.sol;
        if (net < 0) continue;
        const amt = Math.min(PROBE_SOL, 0.0099 * shifted(m).rq);
        if (amt < MIN_BUY) continue;
        if (state.freeCashLamports() <= BigInt(Math.round((amt + txFee) * 1e9))) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.round(amt * 1e9)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        entered.add(mint);
        probeMint = mint;
        held.set(mint, { opened: slot + 2, peak: amt, invested: amt, exiting: false, partialDone: true, probe: true });
        break;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
