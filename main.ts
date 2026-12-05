// Two Dollars, One Replay — second-wave dip bot (paper trading, pump.fun replay).
//
// Strategy: buy the second wave, not the first spike. For each new coin we watch
// its price path from creation: a first push (+25%), then a pullback (-12% from
// the peak), then renewed buying (+8% off the trough) is the entry signal. Size is
// small and fixed (0.05 SOL), exits are fast (take-profit +25%, stop-loss -15%,
// trailing exit, max hold 3000 slots), and positions rotate across distinct coins
// so the 20-coin round-trip bar is met. At most 5 positions open at once.
//
// Determinism: every decision is a pure function of the messages received and the
// hello seed (which this bot does not even need). No clock, no environment reads,
// no unseeded randomness. Candidate lists are always scanned in a fixed order with
// a total tie-break (strength desc, mint asc). Diagnostics go to stderr only;
// stdout carries replies only.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

const SOL_LAMPORTS = BigInt(LAMPORTS_PER_SOL);

// ---- Tuned parameters ----
const BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per entry
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL — minimum counting round trip
const CASH_RESERVE_LAMPORTS = 300_000_000n; // 0.30 SOL kept back for exit fees
const MAX_BUYS_PER_REPLY = 2;
const MAX_HOLD_SLOTS = 3000; // ~20 min at ~0.4 s/slot
const MAX_CANDIDATE_AGE_SLOTS = 6000; // entry only on coins younger than this
const STALE_SLOTS = 3000; // drop quiet candidates after this long without a trade
const MIN_TRADES = 5; // activity floor before entry
const PUSH_RATIO = 1.25; // first push: +25% over the creation price
const PULLBACK_RATIO = 0.88; // pullback: -12% from the peak
const RECOVERY_RATIO = 1.08; // renewed buying: +8% over the trough
const MAX_CHASE_RATIO = 1.3; // never chase a recovery already +30% over the trough
const TAKE_PROFIT_RATIO = 1.25; // exit: +25% over the entry price
const STOP_LOSS_RATIO = 0.85; // exit: -15% under the entry price
const TRAIL_TRIGGER_RATIO = 1.15; // trailing exit arms at +15%
const TRAIL_DROP_RATIO = 0.92; // ...and fires on an 8% fall from the post-entry peak
const SLIPPAGE_BUY_BPS = 200;
const SLIPPAGE_SELL_BPS = 300;
const MAX_OPEN_POSITIONS = 5;

type Track = {
  mint: string;
  createdSlot: number;
  startPrice: number;
  peak: number;
  trough: number;
  phase: number; // 0 watching the push, 1 pushed watching the pullback, 2 pulled back watching the recovery
  trades: number;
  lastTradeSlot: number;
  lastPrice: number;
};

type Entry = {
  mint: string;
  entryPrice: number;
  entrySlot: number;
  peak: number;
};

const tracks = new Map<string, Track>();
const entries = new Map<string, Entry>();
const ordered = new Set<string>(); // mints with a buy order placed, fill not yet seen
const traded = new Set<string>(); // mints already bought once (keeps round trips distinct)
let readyCount = 0; // tracks currently in phase 2 (cheap guard for the candidate scan)
let roundTrips = 0;

function toBig(v: unknown): bigint {
  try {
    if (v === null || v === undefined) return 0n;
    return BigInt(v as string | number | bigint);
  } catch {
    return 0n;
  }
}

// Price of one token in SOL, from virtual reserves: quote / token.
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function curvePrice(curve: any): number {
  if (!curve) return 0;
  return priceOf(toBig(curve.virtual_quote_reserves), toBig(curve.virtual_token_reserves));
}

function removeTrack(mint: string): void {
  const t = tracks.get(mint);
  if (t && t.phase === 2) readyCount -= 1;
  tracks.delete(mint);
}

// Feed one price observation into the per-mint phase machine.
function sample(mint: string, slot: number, price: number, isTrade: boolean): void {
  if (price <= 0) return;
  if (traded.has(mint)) return; // already round-tripped: never track it again
  let t = tracks.get(mint);
  if (!t) {
    t = {
      mint,
      createdSlot: slot,
      startPrice: price,
      peak: price,
      trough: price,
      phase: 0,
      trades: 0,
      lastTradeSlot: slot,
      lastPrice: price,
    };
    tracks.set(mint, t);
  }
  t.lastPrice = price;
  t.lastTradeSlot = slot;
  if (isTrade) t.trades += 1;
  if (price > t.peak) t.peak = price;
  if (t.phase === 0) {
    if (price >= t.startPrice * PUSH_RATIO) {
      t.phase = 1;
      t.trough = t.peak;
    }
  } else if (t.phase === 1) {
    if (price < t.trough) t.trough = price;
    if (price <= t.peak * PULLBACK_RATIO) {
      t.phase = 2;
      readyCount += 1;
    }
  } else if (t.phase === 2) {
    if (price < t.trough) t.trough = price;
  }
}

function onBatch(state: any, batch: any): any[] {
  const slot = typeof state.slot === "number" ? state.slot : 0;
  const orders: any[] = [];

  // 1. Ingest this slot's chain events and marks into the phase machine.
  const events = Array.isArray(batch.events) ? batch.events : [];
  for (const e of events) {
    if (!e || typeof e.mint !== "string") continue;
    if (e.event === "CreateEvent") {
      sample(
        e.mint,
        slot,
        priceOf(toBig(e.virtual_quote_reserves), toBig(e.virtual_token_reserves)),
        false,
      );
    } else if (e.event === "TradeEvent") {
      sample(
        e.mint,
        slot,
        priceOf(toBig(e.virtual_quote_reserves), toBig(e.virtual_token_reserves)),
        true,
      );
    } else if (e.event === "CompleteEvent") {
      removeTrack(e.mint);
    }
  }
  const marks = Array.isArray(batch.marks) ? batch.marks : [];
  for (const m of marks) {
    if (!m || typeof m.mint !== "string") continue;
    sample(
      m.mint,
      slot,
      priceOf(toBig(m.virtual_quote_reserves), toBig(m.virtual_token_reserves)),
      false,
    );
  }

  // 2. Fills: a rejected/failed buy frees the mint for another attempt.
  const fills = Array.isArray(batch.fills) ? batch.fills : [];
  for (const f of fills) {
    if (!f || typeof f.mint !== "string") continue;
    const status = String(f.status ?? "");
    if ((status === "rejected" || status === "failed") && String(f.side ?? "") === "buy") {
      ordered.delete(f.mint);
    }
  }

  // 3. Track positions: record an entry the first time a position appears,
  // and forget entries whose positions are gone (sold or harness-closed).
  const heldMints = new Set<string>([...state.positions.keys()]);
  for (const mint of [...entries.keys()]) {
    if (!heldMints.has(mint)) {
      entries.delete(mint);
      roundTrips += 1;
    }
  }
  for (const mint of [...heldMints].sort()) {
    if (!entries.has(mint)) {
      const p = curvePrice(state.curves.get(mint)) || tracks.get(mint)?.lastPrice || 0;
      if (p > 0) {
        entries.set(mint, { mint, entryPrice: p, entrySlot: slot, peak: p });
        traded.add(mint);
        ordered.delete(mint);
        removeTrack(mint);
      }
    }
  }

  // 4. Exits first: take-profit, stop-loss, trailing exit, max hold.
  let txFee = 105000n;
  try {
    txFee = BigInt(state.txFeeLamports());
  } catch {
    txFee = 105000n;
  }
  for (const mint of [...heldMints].sort()) {
    const pos = state.positions.get(mint);
    const entry = entries.get(mint);
    if (!pos || !entry) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // harness closes completed curves itself
    const p = curvePrice(curve);
    if (p <= 0) continue;
    if (p > entry.peak) entry.peak = p;
    const held = slot - entry.entrySlot;
    let sell = false;
    if (p >= entry.entryPrice * TAKE_PROFIT_RATIO) sell = true;
    else if (p <= entry.entryPrice * STOP_LOSS_RATIO) sell = true;
    else if (entry.peak >= entry.entryPrice * TRAIL_TRIGGER_RATIO && p <= entry.peak * TRAIL_DROP_RATIO) sell = true;
    else if (held >= MAX_HOLD_SLOTS) sell = true;
    if (sell) {
      orders.push({
        side: "sell",
        client_id: state.clientId(),
        mint,
        token_amount: toBig(pos.token_amount).toString(),
        max_slippage_bps: SLIPPAGE_SELL_BPS,
      });
    }
  }

  // 5. Entries: phase-2 candidates, strongest recovery first, mint as tie-break.
  if (readyCount > 0) {
    const pendingBuy = new Set<string>();
    for (const v of state.pending.values()) {
      const o = v && v.order;
      if (o && o.side === "buy" && typeof o.mint === "string") pendingBuy.add(o.mint);
    }
    let openCount = 0;
    try {
      openCount = state.committedPositionCount();
    } catch {
      openCount = state.positions.size;
    }
    let freeCash = 0n;
    try {
      freeCash = BigInt(state.freeCashLamports());
    } catch {
      freeCash = BigInt(state.cash);
    }

    const candidates: { mint: string; strength: number }[] = [];
    for (const t of tracks.values()) {
      if (t.phase !== 2) continue;
      if (traded.has(t.mint) || ordered.has(t.mint) || pendingBuy.has(t.mint)) continue;
      if (heldMints.has(t.mint)) continue;
      const curve = state.curves.get(t.mint);
      if (!curve || curve.complete) continue;
      if (t.trades < MIN_TRADES) continue;
      if (toBig(curve.real_quote_reserves) < SOL_LAMPORTS) continue;
      if (slot - t.lastTradeSlot > 500) continue;
      if (slot - t.createdSlot > MAX_CANDIDATE_AGE_SLOTS) continue;
      if (t.lastPrice <= 0 || t.trough <= 0) continue;
      if (t.lastPrice < t.trough * RECOVERY_RATIO) continue;
      if (t.lastPrice >= t.trough * MAX_CHASE_RATIO) continue;
      candidates.push({ mint: t.mint, strength: t.lastPrice / t.trough });
    }
    candidates.sort(
      (a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );

    let buys = 0;
    for (const c of candidates) {
      if (buys >= MAX_BUYS_PER_REPLY) break;
      if (openCount + buys >= MAX_OPEN_POSITIONS) break;
      const curve = state.curves.get(c.mint);
      if (!curve) continue;
      // Per-mint cap: 100 bps of the mint's real SOL reserve. Take the smaller
      // of the shim's figure and our own computation, then haircut it 10%
      // so a reserve move over the 2-slot latency cannot breach the cap.
      let cap = 0n;
      try {
        cap = BigInt(state.maxBuyLamports(curve));
      } catch {
        cap = 0n;
      }
      const reserveCap = (toBig(curve.real_quote_reserves) * 100n) / 10000n;
      if (cap <= 0n) cap = reserveCap;
      else if (reserveCap < cap) cap = reserveCap;
      let size = BUY_LAMPORTS;
      const softCap = (cap * 90n) / 100n;
      if (softCap < size) size = softCap;
      if (size < MIN_BUY_LAMPORTS) continue;
      if (freeCash < size + txFee + CASH_RESERVE_LAMPORTS) continue;
      orders.push({
        side: "buy",
        client_id: state.clientId(),
        mint: c.mint,
        quote_lamports: size.toString(),
        max_slippage_bps: SLIPPAGE_BUY_BPS,
      });
      ordered.add(c.mint);
      freeCash -= size + txFee;
      buys += 1;
    }
  }

  // 6. Periodic prune of quiet candidates (keeps the scan cheap and bounded).
  if (slot % 500 === 0) {
    for (const mint of [...tracks.keys()]) {
      const t = tracks.get(mint);
      if (!t) continue;
      if (heldMints.has(mint) || ordered.has(mint)) continue;
      if (slot - t.lastTradeSlot > STALE_SLOTS) removeTrack(mint);
    }
  }

  return orders;
}

function onDone(state: any, done: any): void {
  console.error(
    `[done] reason=${done?.reason ?? "?"} roundTrips=${roundTrips} ` +
      `open=${state.positions.size} cash=${state.cash.toString()} lamports`,
  );
}

runBot({ onBatch, onDone });
