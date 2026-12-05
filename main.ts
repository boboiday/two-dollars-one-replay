import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

// Two Dollars, One Replay — pullback + new-high momentum bot, version 2.
//
// The version 1 flaw was buying an 8% bounce off the pullback trough. On
// pump.fun that bounce is usually a dead-cat bounce: the coin keeps falling.
// Version 2 never buys a bounce. It waits for a genuine second leg: the
// recovery must break ABOVE the first push peak (a new high), and the
// recovery itself must be buy-dominated (more SOL bought than sold, and more
// buy observations than sell observations). Losers are cut at -8%, winners
// banked at +18%, a trailing exit arms at +10% and fires on a 6% give-back
// from the post-entry peak, and no position is held longer than 1500 slots.
//
// Price feed: the harness marks give the latest reserves for each curve
// (state.curves). Raw batch events are also parsed tolerantly as a second
// channel, so trade flow is visible even for mints with no mark yet. Flow
// is inferred from reserve changes: SOL reserves rising means net buying,
// SOL reserves falling means net selling.
//
// Determinism: every decision is a pure function of the hello seed and the
// batches received. Candidates are considered in a fixed order (dominance
// score descending, mint ascending). No clock, no environment, no unseeded
// randomness. Standard library only.

const SOL = LAMPORTS_PER_SOL;

const BUY_LAMPORTS = 50_000_000n;
const MIN_BUY_LAMPORTS = 10_000_000n;
const CASH_RESERVE_LAMPORTS = 300_000_000n;
const MAX_POSITIONS = 5;
const MAX_BUYS_PER_REPLY = 2;
const MAX_ORDERS_PER_REPLY = 16;
const SLIPPAGE_BPS = 300;

const PULLBACK_DROP = 0.12;
const MIN_TRADES = 8;
const MAX_COIN_AGE_SLOTS = 4000;
const MIN_REAL_SOL_LAMPORTS = 2_000_000_000n;
const MAX_IDLE_SLOTS = 300;
const BUY_DOMINANCE_RATIO = 1.5;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.1;
const TRAIL_FALL = 0.06;
const MAX_HOLD_SLOTS = 1500;

type CurveState = {
  mint: string;
  created_slot: number | null;
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
  real_token_reserves: bigint;
  real_quote_reserves: bigint;
  reserves_slot: number | null;
  trades: number;
  complete: boolean;
};

type PositionState = {
  token_amount: bigint;
  cost_lamports: bigint;
};

type PendingState = {
  order: { side: string; mint: string };
  seq: number;
  decided_slot: number;
};

type BotStateView = {
  hello: { seed?: unknown };
  seq: number;
  slot: number;
  cash: bigint;
  positions: Map<string, PositionState>;
  curves: Map<string, CurveState>;
  pending: Map<string, PendingState>;
  clientId: () => string;
  txFeeLamports: () => bigint;
  freeCashLamports: () => bigint;
  committedPositionCount: () => number;
  maxBuyLamports: (mint: string) => bigint;
};

type BatchView = {
  seq: number;
  slot: number;
  events: unknown[];
  marks: unknown[];
  fills: unknown[];
  account: unknown;
};

type OrderOut = {
  side: "buy" | "sell";
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
  client_id: string;
};

type MintTrack = {
  firstSlot: number;
  lastTradeSlot: number;
  lastRealSol: bigint;
  trades: number;
  lastVq: bigint;
  lastVt: bigint;
  peak: number;
  trough: number;
  pulledBack: boolean;
  buySol: number;
  sellSol: number;
  buyTrades: number;
  sellTrades: number;
};

type OpenPosition = {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
};

const tracks = new Map<string, MintTrack>();
const open = new Map<string, OpenPosition>();
const finished = new Set<string>();
let helloSeed = "";

function priceOf(vq: bigint, vt: bigint): number {
  if (vq <= 0n || vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function asBigInt(v: unknown): bigint | null {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    try {
      return BigInt(v.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function pickField(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      firstSlot: slot,
      lastTradeSlot: slot,
      lastRealSol: 0n,
      trades: 0,
      lastVq: 0n,
      lastVt: 0n,
      peak: 0,
      trough: 0,
      pulledBack: false,
      buySol: 0,
      sellSol: 0,
      buyTrades: 0,
      sellTrades: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

function resetRecovery(t: MintTrack): void {
  t.buySol = 0;
  t.sellSol = 0;
  t.buyTrades = 0;
  t.sellTrades = 0;
}

function observe(
  mint: string,
  slot: number,
  vq: bigint,
  vt: bigint,
  rq: bigint,
): { price: number; isNewHigh: boolean } {
  const t = trackFor(mint, slot);
  const price = priceOf(vq, vt);
  let isNewHigh = false;
  if (price <= 0) return { price, isNewHigh };
  if (rq > 0n) t.lastRealSol = rq;
  if (t.lastVq > 0n && t.lastVt > 0n && (vq !== t.lastVq || vt !== t.lastVt)) {
    t.lastTradeSlot = slot;
    t.trades += 1;
    if (t.pulledBack) {
      if (vq > t.lastVq) {
        t.buySol += Number(vq - t.lastVq) / Number(SOL);
        t.buyTrades += 1;
      } else if (vq < t.lastVq) {
        t.sellSol += Number(t.lastVq - vq) / Number(SOL);
        t.sellTrades += 1;
      }
    }
  }
  t.lastVq = vq;
  t.lastVt = vt;
  if (t.peak <= 0) {
    t.peak = price;
    return { price, isNewHigh };
  }
  if (t.pulledBack && price > t.peak) {
    isNewHigh = true;
  } else if (price > t.peak) {
    t.peak = price;
    t.pulledBack = false;
    t.trough = 0;
    resetRecovery(t);
  } else if (!t.pulledBack && price <= t.peak * (1 - PULLBACK_DROP)) {
    t.pulledBack = true;
    t.trough = price;
    resetRecovery(t);
  } else if (t.pulledBack && price < t.trough) {
    t.trough = price;
    resetRecovery(t);
  }
  return { price, isNewHigh };
}

function readReserves(src: Record<string, unknown>): {
  vq: bigint | null;
  vt: bigint | null;
  rq: bigint | null;
  rt: bigint | null;
} {
  const sources: Record<string, unknown>[] = [src];
  for (const key of ["data", "reserves", "curve", "post", "state"]) {
    const v = src[key];
    if (v && typeof v === "object") sources.push(v as Record<string, unknown>);
  }
  const find = (keys: string[]): bigint | null => {
    for (const obj of sources) {
      const b = asBigInt(pickField(obj, keys));
      if (b !== null) return b;
    }
    return null;
  };
  return {
    vq: find([
      "virtual_quote_reserves",
      "virtualQuoteReserves",
      "virtual_sol_reserves",
      "virtualSolReserves",
      "post_virtual_quote_reserves",
      "post_virtual_sol_reserves",
    ]),
    vt: find(["virtual_token_reserves", "virtualTokenReserves", "post_virtual_token_reserves"]),
    rq: find([
      "real_quote_reserves",
      "realQuoteReserves",
      "real_sol_reserves",
      "realSolReserves",
      "post_real_quote_reserves",
      "post_real_sol_reserves",
    ]),
    rt: find(["real_token_reserves", "realTokenReserves", "post_real_token_reserves"]),
  };
}

type ParsedEvent = {
  mint: string;
  kind: "create" | "trade" | "complete" | "other";
  isBuy: boolean | null;
  solLamports: bigint | null;
  vq: bigint | null;
  vt: bigint | null;
  rq: bigint | null;
};

function parseEvent(ev: unknown): ParsedEvent | null {
  if (!ev || typeof ev !== "object") return null;
  const obj = ev as Record<string, unknown>;
  const mintRaw = pickField(obj, ["mint", "token", "address", "mint_address"]);
  if (typeof mintRaw !== "string" || mintRaw.length === 0) return null;
  const typeRaw = pickField(obj, ["type", "kind", "event", "event_type", "name"]);
  const typeStr = typeof typeRaw === "string" ? typeRaw.toLowerCase() : "";
  let kind: ParsedEvent["kind"] = "other";
  if (typeStr.includes("create")) kind = "create";
  else if (typeStr.includes("trade") || typeStr.includes("buy") || typeStr.includes("sell")) kind = "trade";
  else if (typeStr.includes("complete") || typeStr.includes("migrat")) kind = "complete";
  let isBuy: boolean | null = null;
  const buyFlag = pickField(obj, ["is_buy", "isBuy", "buy"]);
  if (typeof buyFlag === "boolean") {
    isBuy = buyFlag;
  } else {
    const side = pickField(obj, ["side", "direction"]);
    if (typeof side === "string") {
      if (side.toLowerCase() === "buy") isBuy = true;
      else if (side.toLowerCase() === "sell") isBuy = false;
    }
  }
  if (kind === "other" && isBuy !== null) kind = "trade";
  const solLamports = asBigInt(
    pickField(obj, ["sol_amount", "solAmount", "quote_amount", "quoteAmount", "lamports", "sol", "amount_sol"]),
  );
  const res = readReserves(obj);
  return { mint: mintRaw, kind, isBuy, solLamports, vq: res.vq, vt: res.vt, rq: res.rq };
}

function decideOrders(state: BotStateView, batch: BatchView): OrderOut[] {
  const slot = state.slot;
  const orders: OrderOut[] = [];
  const newHighs = new Map<string, number>();

  const events = Array.isArray(batch.events) ? batch.events : [];
  for (const raw of events) {
    const parsed = parseEvent(raw);
    if (!parsed) continue;
    if (parsed.kind === "complete") {
      finished.add(parsed.mint);
      continue;
    }
    if (parsed.kind === "create") {
      const t = trackFor(parsed.mint, slot);
      if (parsed.vq !== null && parsed.vt !== null) {
        const seen = observe(parsed.mint, slot, parsed.vq, parsed.vt, parsed.rq ?? 0n);
        if (seen.isNewHigh) newHighs.set(parsed.mint, seen.price);
      } else {
        void t;
      }
      continue;
    }
    if (parsed.kind === "trade") {
      const t = trackFor(parsed.mint, slot);
      t.lastTradeSlot = slot;
      if (parsed.vq !== null && parsed.vt !== null) {
        const seen = observe(parsed.mint, slot, parsed.vq, parsed.vt, parsed.rq ?? 0n);
        if (seen.isNewHigh) newHighs.set(parsed.mint, seen.price);
      } else {
        t.trades += 1;
        if (t.pulledBack && parsed.solLamports !== null && parsed.isBuy !== null) {
          if (parsed.isBuy) {
            t.buySol += Number(parsed.solLamports) / Number(SOL);
            t.buyTrades += 1;
          } else {
            t.sellSol += Number(parsed.solLamports) / Number(SOL);
            t.sellTrades += 1;
          }
        }
      }
    }
  }

  const curveMints = [...state.curves.keys()].sort();
  for (const mint of curveMints) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) continue;
    const seen = observe(
      mint,
      slot,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      curve.real_quote_reserves,
    );
    if (seen.isNewHigh) newHighs.set(mint, seen.price);
  }

  const pendingBuyMints = new Set<string>();
  const pendingSellMints = new Set<string>();
  for (const [, p] of state.pending) {
    if (!p || !p.order || typeof p.order.mint !== "string") continue;
    if (p.order.side === "sell") pendingSellMints.add(p.order.mint);
    else pendingBuyMints.add(p.order.mint);
  }

  const heldMints = [...state.positions.keys()].sort();
  for (const mint of heldMints) {
    const pos = state.positions.get(mint);
    if (!pos) continue;
    if (pendingSellMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    const price =
      curve && curve.virtual_token_reserves > 0n
        ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
        : pos.token_amount > 0n
          ? Number(pos.cost_lamports) / Number(pos.token_amount)
          : 0;
    if (price <= 0) continue;
    let entry = open.get(mint);
    if (!entry) {
      entry = { entryPrice: price, entrySlot: slot, peakPrice: price };
      open.set(mint, entry);
    }
    if (price > entry.peakPrice) entry.peakPrice = price;
    let exit = false;
    if (!curve || !curve.complete) {
      if (price <= entry.entryPrice * (1 - STOP_LOSS)) exit = true;
      else if (price >= entry.entryPrice * (1 + TAKE_PROFIT)) exit = true;
      else if (
        entry.peakPrice >= entry.entryPrice * (1 + TRAIL_ARM) &&
        price <= entry.peakPrice * (1 - TRAIL_FALL)
      )
        exit = true;
      else if (slot - entry.entrySlot >= MAX_HOLD_SLOTS) exit = true;
    }
    if (exit) {
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
        client_id: state.clientId(),
      });
      finished.add(mint);
      open.delete(mint);
    }
  }
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint)) {
      finished.add(mint);
      open.delete(mint);
    }
  }

  const committed = state.committedPositionCount();
  const freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  type Candidate = { mint: string; score: number };
  const candidates: Candidate[] = [];
  const newHighMints = [...newHighs.keys()].sort();
  for (const mint of newHighMints) {
    if (finished.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve && curve.complete) continue;
    const t = tracks.get(mint);
    if (!t) continue;
    if (t.trades < MIN_TRADES) continue;
    if (slot - t.firstSlot > MAX_COIN_AGE_SLOTS) continue;
    if (slot - t.lastTradeSlot > MAX_IDLE_SLOTS) continue;
    if (t.lastRealSol < MIN_REAL_SOL_LAMPORTS) continue;
    if (t.buyTrades <= t.sellTrades) continue;
    if (t.buySol <= 0) continue;
    if (t.buySol < 0.5) continue; // demand real SOL behind the breakout, not just a ratio
    if (!(t.buySol > BUY_DOMINANCE_RATIO * t.sellSol)) continue;
    const score = t.buySol / Math.max(t.sellSol, 0.000001);
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

  const boughtMints = new Set<string>();
  let buys = 0;
  let spent = 0n;
  for (const c of candidates) {
    if (buys >= MAX_BUYS_PER_REPLY) break;
    if (committed + buys >= MAX_POSITIONS) break;
    if (orders.length >= MAX_ORDERS_PER_REPLY) break;
    const cap = state.maxBuyLamports(c.mint);
    const ninety = (cap * 90n) / 100n;
    const size = ninety < BUY_LAMPORTS ? ninety : BUY_LAMPORTS;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (freeCash - spent - size - txFee < CASH_RESERVE_LAMPORTS) continue;
    orders.push({
      side: "buy",
      mint: c.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
      client_id: state.clientId(),
    });
    spent += size + txFee;
    buys += 1;
    boughtMints.add(c.mint);
  }

  for (const mint of newHighMints) {
    if (boughtMints.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
    const t = tracks.get(mint);
    const price = newHighs.get(mint);
    if (!t || price === undefined) continue;
    t.peak = price;
    t.pulledBack = false;
    t.trough = 0;
    resetRecovery(t);
  }

  return orders;
}

runBot({
  onHello(state) {
    const view = state as unknown as BotStateView;
    helloSeed = typeof view.hello.seed === "string" ? view.hello.seed : "";
  },
  onBatch(state, batch) {
    return decideOrders(state as unknown as BotStateView, batch as unknown as BatchView);
  },
  onDone() {},
});
