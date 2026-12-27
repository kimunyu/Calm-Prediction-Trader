// Pure strategy logic for the predicted-predictions-week-01 entry
// (Calm Prediction Trader, restart version).
// No network, no secrets, no I/O: everything here is unit-testable.
//
// The race is scored by MPPM(gamma = 10) over UTC calendar-day splits, which
// punishes variance hard. Prediction contracts settle at $1 or $0 and are
// paid for in full in cash (no leverage).
//
// Fee model (verified from live v1 fills): the venue charges
//   fee = 0.05 * qty * p * (1 - p)   per side,
// so at p = 0.90 the fee is ~0.5% of notional per side, but at p = 0.71 it
// is ~1.45% per side. V1 entered 10 contracts x 3% of equity (30% gross,
// band down to 0.70): entry fees plus mark-to-mid pushed equity to -0.65%
// immediately, a daily-loss flatten then paid the exit fees too, and the
// round trip ended at -1.05% with a total halt. V2 is built around that
// lesson: only high favourites (0.85-0.95, where p*(1-p) is small), tiny
// sizing (1% of equity per contract, 12% gross cap, no second tranche, so
// total entry fees are ~0.05% of equity), and NO portfolio flatten on daily
// loss or drawdown — those gates only block new entries while existing
// positions are held, because flattening pays the fee a second time and
// locks in the loss. Positions exit only on a catastrophic stop, a
// near-certain take profit, or the final flat-by time.

import { createHash } from "node:crypto";

export const CONFIG = Object.freeze({
  slug: "predicted-predictions-week-01",
  // Universe: liquid high favourites only, one side per event. The 0.85
  // floor keeps p*(1-p) — and therefore the per-side fee — small.
  minPrice: 0.85, // favourite band, lower edge
  maxPrice: 0.95, // never chase above this on entry
  maxSpread: 0.02,
  minDaysToEnd: 8, // contract must end at least this far out...
  noEndBefore: "2027-01-10T00:00:00Z", // ...and never before this date
  maxPositions: 12,
  targetPositions: 10, // initial basket size goal (>= 10 fills needed)
  // Sizing: 1% of equity per contract, no second tranche, hard caps below.
  // A full 12-contract basket is 12% gross; entry fees at p ~0.90 are
  // ~0.5% of that notional, i.e. ~0.06% of equity in total.
  tranche1Pct: 0.01,
  maxPerContractPct: 0.01,
  maxGrossPct: 0.12,
  // Venue fee: fee = feeRate * qty * p * (1 - p) per side.
  feeRate: 0.05,
  // Exits: catastrophic stop or near-certain take profit only; otherwise
  // hold to the final flat-by time. No daily profit/loss flattening.
  stopDrop: 0.15, // sell if price falls 0.15 below entry...
  stopFloor: 0.65, // ...or below 0.65 outright
  takeProfitPrice: 0.985, // at 0.985 the remaining upside is not worth it
  // Portfolio risk (UTC day splits are what the scorer uses). These gates
  // block NEW entries only; held positions are never flattened by them.
  dailyLossPct: 0.0035, // -0.35% on the day: no new entries that day
  maxDrawdownPct: 0.008, // -0.8% from peak: no new entries for the window
  maxRoundTripsPerDay: 4,
  maxRoundTripsTotal: 16,
  noNewEntryAfter: "2027-01-02T12:00:00Z",
  flatBy: "2027-01-02T20:00:00Z",
  deadline: "2027-01-02T23:47:00Z",
  // Venue contract defaults (confirmed per-instrument when live).
  defaultMinQty: 5,
  defaultQtyIncrement: 0.01,
  // A pending (accepted, not yet reconciled) order blocks new orders on the
  // same symbol for this long; fills on predicted.gg are asynchronous.
  pendingBlockMs: 45 * 60 * 1000,
});

const DAY_MS = 86_400_000;
// Float guard: 0.90 - 0.75 is 0.149999... in binary, but it IS a 0.15 drop.
const EPS = 1e-9;

// ---------- symbols ----------

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * market slug the way the official starter builds it (the venue API does not
 * send the Polymarket token id, so contracts are found by this name).
 * Long slugs are truncated with a hash suffix so the symbol fits 64 chars.
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash("sha256")
      .update(`${name}:${token}`)
      .digest("hex")
      .slice(0, 8)
      .toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, "")}_${hash}`;
  }
  return name + suffix;
}

export function isPredictionSymbol(symbol) {
  return typeof symbol === "string" && /_(YES|NO)\.POLYMARKET$/.test(symbol);
}

/** Event identity of a contract symbol: both sides share one event key. */
export function eventKey(symbol) {
  return String(symbol ?? "").replace(/_(YES|NO)\.POLYMARKET$/, "");
}

// ---------- universe selection ----------

/**
 * Pick the tradable basket from priced candidates.
 * candidate: { symbol, token, slug, side, volume24hr, endsAt (ms),
 *              bid, ask, mid }
 * Filters: prediction symbol, favourite band, tight spread, end date at
 * least CONFIG.minDaysToEnd out and not before CONFIG.noEndBefore. One side
 * per event (the favourite = higher mid). Most liquid first, capped at
 * CONFIG.maxPositions. Candidates without a real book (bid/ask) are dropped:
 * a price we cannot verify is a price we do not trade on.
 */
export function selectUniverse(candidates, now = Date.now()) {
  const earliestEnd = Math.max(now + CONFIG.minDaysToEnd * DAY_MS, Date.parse(CONFIG.noEndBefore));
  const byEvent = new Map();
  for (const c of candidates ?? []) {
    if (!c || !isPredictionSymbol(c.symbol)) continue;
    const { bid, ask } = c;
    if (!(bid > 0) || !(ask > 0) || ask < bid) continue;
    const mid = c.mid ?? (bid + ask) / 2;
    if (mid < CONFIG.minPrice || mid > CONFIG.maxPrice) continue;
    if (ask - bid > CONFIG.maxSpread + EPS) continue; // 0.91-0.89 floats above 0.02
    if (!(c.endsAt >= earliestEnd)) continue;
    const key = eventKey(c.symbol);
    const prev = byEvent.get(key);
    if (!prev || mid > prev.mid) byEvent.set(key, { ...c, mid, spread: ask - bid });
  }
  return [...byEvent.values()]
    .sort((a, b) => (b.volume24hr ?? 0) - (a.volume24hr ?? 0))
    .slice(0, CONFIG.maxPositions);
}

// ---------- momentum ----------

/**
 * Short-momentum entry filter over the bot's own 15-minute price samples.
 * Entry is allowed when the price is at/above the short moving average
 * (mean of the last up-to-8 samples, ~2h) or the tape is flat; a price
 * falling through its average blocks the entry. With fewer than two samples
 * there is no tape to disagree with, so entry is allowed (this is what lets
 * the initial basket reach >= 10 fills on day one).
 * samples: [{ t, price }] oldest first.
 */
export function momentumOk(samples, price) {
  const prices = (samples ?? []).map((s) => s.price).filter((p) => p > 0);
  if (!(price > 0)) return { ok: false, ma: null, reasons: ["no price"] };
  if (prices.length < 2) return { ok: true, ma: null, reasons: ["no tape yet"] };
  const window = prices.slice(-8);
  const ma = window.reduce((a, b) => a + b, 0) / window.length;
  const ok = price >= ma - 0.002; // flat counts as not fighting us
  return {
    ok,
    ma,
    reasons: [ok ? "price >= short MA" : "price below short MA (falling)"],
  };
}

// ---------- sizing ----------

/**
 * Notional (USD) for a new position on one contract, honouring the
 * per-contract cap, the gross cap and the max-positions rule. There is no
 * second tranche: a contract is bought once at 1% of equity and held.
 * input: { equity, positionValue, grossValue, openPositions, isNew }
 * Returns 0 when nothing fits.
 */
export function trancheNotional(input) {
  const {
    equity,
    positionValue = 0,
    grossValue = 0,
    openPositions = 0,
    isNew,
  } = input;
  if (!(equity > 0)) return 0;
  if (isNew && openPositions >= CONFIG.maxPositions) return 0;
  const want = CONFIG.tranche1Pct * equity;
  const perRoom = CONFIG.maxPerContractPct * equity - Math.abs(positionValue);
  const grossRoom = CONFIG.maxGrossPct * equity - Math.abs(grossValue);
  const notional = Math.min(want, perRoom, grossRoom);
  // Dust guard: below 0.5% of equity the spread/fees eat the idea.
  return notional >= 0.005 * equity ? notional : 0;
}

/**
 * Contract quantity for a USD notional at `price`, floored to the venue
 * qty_increment and respecting min_qty. Returns 0 when the floored quantity
 * would be below min_qty (never round up into a bigger position).
 */
export function qtyForNotional(notional, price, { minQty = CONFIG.defaultMinQty, qtyIncrement = CONFIG.defaultQtyIncrement } = {}) {
  if (!(notional > 0) || !(price > 0)) return 0;
  const inc = qtyIncrement > 0 ? qtyIncrement : CONFIG.defaultQtyIncrement;
  const steps = Math.floor(notional / price / inc + 1e-9);
  const qty = Number((steps * inc).toFixed(10));
  return qty >= minQty ? qty : 0;
}

/**
 * Quantity to sell for a fraction of a held position. A full close sends the
 * exact held quantity; a partial close floors to qty_increment. Returns the
 * quantity as a decimal string, or null when nothing sensible can be sent.
 */
export function sellQty(qtyHeld, fraction, { qtyIncrement = CONFIG.defaultQtyIncrement } = {}) {
  if (!(qtyHeld > 0) || !(fraction > 0)) return null;
  if (fraction >= 1) return String(Number(qtyHeld.toFixed(10)));
  const inc = qtyIncrement > 0 ? qtyIncrement : CONFIG.defaultQtyIncrement;
  const steps = Math.floor((qtyHeld * fraction) / inc + 1e-9);
  const qty = Number((steps * inc).toFixed(10));
  return qty > 0 ? String(qty) : null;
}

/**
 * Estimated venue fee for one side of a trade, from the verified model
 * fee = 0.05 * qty * p * (1 - p). At p = 0.90 that is ~0.5% of notional;
 * at p = 0.71 it is ~1.45% — the reason v2 only buys 0.85-0.95 favourites
 * and holds them instead of flattening on daily noise.
 */
export function estimatedFee(qty, price) {
  if (!(qty > 0) || !(price > 0) || price >= 1) return 0;
  return CONFIG.feeRate * qty * price * (1 - price);
}

// ---------- per-position exit ----------

/**
 * Catastrophic stop / near-certain take-profit for one held contract.
 * Anything in between is held: exiting early pays the venue fee again and
 * forfeits the favourite's drift towards $1.
 * input: { entryPrice, price }
 */
export function positionExit({ entryPrice, price }) {
  if (!(entryPrice > 0) || !(price > 0)) {
    return { exit: false, reasons: ["insufficient data"] };
  }
  if (price >= CONFIG.takeProfitPrice) {
    return { exit: true, reasons: ["take profit: price >= 0.985"] };
  }
  if (price < CONFIG.stopFloor) {
    return { exit: true, reasons: ["stop: price below 0.65"] };
  }
  if (entryPrice - price >= CONFIG.stopDrop - EPS) {
    return { exit: true, reasons: ["stop: fell >= 0.15 from entry"] };
  }
  return { exit: false, reasons: [] };
}

// ---------- portfolio-level risk gates ----------

/**
 * Daily / window risk gates.
 * input: { now (Date|ms), equity, dayOpenEquity, peakEquity,
 *          roundTripsToday, roundTripsTotal, halted }
 */
export function riskGates(input) {
  const now = input.now instanceof Date ? input.now.getTime() : input.now;
  const { equity, dayOpenEquity, peakEquity } = input;
  const dayPnlPct = dayOpenEquity > 0 ? equity / dayOpenEquity - 1 : 0;
  const drawdownPct = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  const reasons = [];

  let flatAll = false;
  let noNewEntries = false;
  let halted = Boolean(input.halted);

  // flatAll is ONLY the final flat-by time. Daily-loss and drawdown gates
  // block new entries but never flatten held positions: flattening pays
  // the exit fee and locks in a mark-to-mid loss (the v1 lesson).
  if (now >= Date.parse(CONFIG.flatBy)) {
    flatAll = true;
    noNewEntries = true;
    reasons.push("flat-by time reached");
  } else if (now >= Date.parse(CONFIG.noNewEntryAfter)) {
    noNewEntries = true;
    reasons.push("no new entries after 2027-01-02T12:00Z");
  }
  if (dayPnlPct <= -CONFIG.dailyLossPct + EPS) {
    noNewEntries = true;
    reasons.push("daily loss limit: no new entries (positions held)");
  }
  if (drawdownPct <= -CONFIG.maxDrawdownPct + EPS) {
    noNewEntries = true;
    halted = true;
    reasons.push("max drawdown: no new entries for the window (positions held)");
  }
  if ((input.roundTripsToday ?? 0) >= CONFIG.maxRoundTripsPerDay) {
    noNewEntries = true;
    reasons.push("daily round-trip cap");
  }
  if ((input.roundTripsTotal ?? 0) >= CONFIG.maxRoundTripsTotal) {
    noNewEntries = true;
    reasons.push("total round-trip cap");
  }
  if (halted) noNewEntries = true;

  return { flatAll, noNewEntries, halted, dayPnlPct, drawdownPct, reasons };
}

// ---------- pending orders (async fills) ----------

/**
 * A pending order blocks any new order on the same symbol until it is
 * reconciled against venue positions or expires. Market orders on
 * predicted.gg are accepted first and fill asynchronously, so without this
 * the next cycle could double-order a position that is about to appear.
 * pending: { [symbol]: { side, at, clientOrderId, ... } }
 */
export function pendingBlocks(pending, symbol, now = Date.now()) {
  const p = pending?.[symbol];
  if (!p) return false;
  return now - p.at < CONFIG.pendingBlockMs;
}

/**
 * Reconcile pending orders against venue positions.
 * heldQty: Map symbol -> qty (>0 when held).
 * Returns { cleared: [{symbol, pending, outcome}], pending: {...} } where
 * outcome is "filled" (buy now held / sell now flat) or "expired" (block
 * window passed with no matching position change; the caller logs it and
 * may retry with a fresh seq). A pending order inside its block window with
 * no position change yet stays pending.
 */
export function reconcilePending(pending, heldQty, now = Date.now()) {
  const cleared = [];
  const still = {};
  for (const [symbol, p] of Object.entries(pending ?? {})) {
    const held = (heldQty.get(symbol) ?? 0) > 0;
    const filled = p.side === "buy" ? held : !held;
    if (filled) {
      cleared.push({ symbol, pending: p, outcome: "filled" });
    } else if (now - p.at >= CONFIG.pendingBlockMs) {
      cleared.push({ symbol, pending: p, outcome: "expired" });
    } else {
      still[symbol] = p;
    }
  }
  return { cleared, pending: still };
}

// ---------- order shape ----------

/**
 * Race order for a prediction contract, in the exact shape the official
 * starter sends: market, gtc, asset_class "prediction", qty as a decimal
 * string. client_order_id is filled in by the caller (mf1.<commit8>.<seq>
 * when live; a dry-run placeholder otherwise). No position_effect: the
 * starter does not send one for this class.
 */
export function buildRaceOrder({ symbol, side, qty }) {
  if (!isPredictionSymbol(symbol)) {
    throw new Error(`refusing non-prediction symbol: ${symbol}`);
  }
  if (side !== "buy" && side !== "sell") throw new Error(`bad side: ${side}`);
  if (!(Number(qty) > 0)) throw new Error(`bad qty: ${qty}`);
  return {
    client_order_id: "dry-run",
    symbol,
    asset_class: "prediction",
    side,
    type: "market",
    qty: String(qty),
    time_in_force: "gtc",
  };
}

// ---------- order ids & bind nonce ----------

export function isValidCommit8(commit8) {
  return typeof commit8 === "string" && /^[0-9a-f]{8}$/.test(commit8);
}

/** Race order tag: mf1.<commit8>.<seq>. Throws on a bad commit8/seq. */
export function clientOrderId(commit8, seq) {
  if (!isValidCommit8(commit8)) throw new Error("COMMIT8 must be 8 lowercase hex chars");
  if (!Number.isInteger(seq) || seq < 1) throw new Error("seq must be a positive integer");
  return `mf1.${commit8}.${seq}`;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, unpadded. */
export function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce, exactly as the official starter computes it:
 *   "mf1:" + lowercase_unpadded_rfc4648_base32(
 *     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")
 *   ).slice(0, 40)
 */
export function bindNonce(slug, makefunAccountId, agentId) {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("slug, makefunAccountId and agentId are all required");
  }
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`, "utf8")
    .digest();
  return `mf1:${base32Lower(digest.subarray(0, 25))}`;
}

const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/**
 * Bind order parameters, defaulting exactly to the official starter: one
 * far-below-touch resting BTC-USD limit buy (asset_class "crypto",
 * qty "0.0001", limit_price "1", time_in_force "gtc") carrying the bind
 * nonce. It never fills, so it adds no fill and no out-of-class fill.
 * A BTC-USD limit at or above 1000 is refused unless BIND_ALLOW_HIGH_LIMIT=1.
 */
export function buildBindOrder(env, nonce) {
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce ?? "")) {
    throw new Error("bind nonce must match mf1:<40 base32 chars>");
  }
  const symbol = env.BIND_SYMBOL?.trim() || "BTC-USD";
  const assetClass = env.BIND_ASSET_CLASS?.trim() || "crypto";
  const qty = env.BIND_QTY?.trim() || "0.0001";
  const limitPrice = env.BIND_LIMIT_PRICE?.trim() || "1";
  const timeInForce = env.BIND_TIME_IN_FORCE?.trim() || "gtc";
  if (!DECIMAL_RE.test(qty) || Number(qty) <= 0) {
    throw new Error("BIND_QTY must be a positive decimal string");
  }
  if (!DECIMAL_RE.test(limitPrice) || Number(limitPrice) <= 0) {
    throw new Error("BIND_LIMIT_PRICE must be a positive decimal string");
  }
  if (symbol === "BTC-USD" && Number(limitPrice) >= 1000 && env.BIND_ALLOW_HIGH_LIMIT !== "1") {
    throw new Error(
      "refusing BTC-USD bind limit_price >= 1000: the bind order must rest " +
        "far below the touch and never fill (set BIND_ALLOW_HIGH_LIMIT=1 " +
        "only if you really mean it)"
    );
  }
  return {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: "buy",
    type: "limit",
    qty,
    limit_price: limitPrice,
    time_in_force: timeInForce,
  };
}

/** API key from env: PREDICTED_API_KEY, or the starter's CT_API_KEY alias. */
export function predictedApiKey(env) {
  return env.PREDICTED_API_KEY?.trim() || env.CT_API_KEY?.trim() || null;
}

// ---------- live-mode guard ----------

/**
 * Live trading is refused unless every prerequisite is present. Pure and
 * testable: pass the env-like object in.
 */
export function liveGuard(env) {
  const problems = [];
  if (env.LIVE !== "1") problems.push("LIVE=1 not set (dry-run)");
  if (!predictedApiKey(env)) problems.push("PREDICTED_API_KEY (or CT_API_KEY) not set");
  if (!isValidCommit8(env.COMMIT8 ?? "")) {
    problems.push("COMMIT8 missing or not 8 lowercase hex chars");
  }
  return { live: problems.length === 0, problems };
}
