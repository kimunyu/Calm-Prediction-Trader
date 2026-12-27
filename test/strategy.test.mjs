// Unit tests for the prediction-market strategy + Polymarket parsing.
// node:test, no network, no secrets.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONFIG,
  bindNonce,
  buildBindOrder,
  buildRaceOrder,
  clientOrderId,
  contractSymbol,
  estimatedFee,
  eventKey,
  isPredictionSymbol,
  liveGuard,
  momentumOk,
  pendingBlocks,
  positionExit,
  qtyForNotional,
  reconcilePending,
  riskGates,
  selectUniverse,
  sellQty,
  trancheNotional,
} from "../lib/strategy.mjs";
import { attachBooks, candidatesFromGamma, prefilterCandidates } from "../lib/client.mjs";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const FAR_END = Date.parse("2027-02-01T00:00:00Z");

function candidate(overrides = {}) {
  return {
    symbol: "WILL_IT_RAIN_YES.POLYMARKET",
    token: "111",
    slug: "will-it-rain",
    side: "YES",
    volume24hr: 100_000,
    endsAt: FAR_END,
    bid: 0.89,
    ask: 0.91,
    mid: 0.9,
    ...overrides,
  };
}

// ---------- universe filter ----------

test("selectUniverse keeps liquid favourites in band with tight spread", () => {
  const picks = selectUniverse([candidate()], NOW);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].symbol, "WILL_IT_RAIN_YES.POLYMARKET");
});

test("selectUniverse rejects out-of-band, wide-spread, soon-ending, bookless", () => {
  const cases = [
    candidate({ symbol: "A_YES.POLYMARKET", bid: 0.5, ask: 0.52, mid: 0.51 }), // too cheap
    candidate({ symbol: "B_YES.POLYMARKET", bid: 0.96, ask: 0.97, mid: 0.965 }), // chase zone
    candidate({ symbol: "C_YES.POLYMARKET", bid: 0.87, ask: 0.92, mid: 0.895 }), // spread 0.05
    candidate({ symbol: "C2_YES.POLYMARKET", bid: 0.83, ask: 0.85, mid: 0.84 }), // below 0.85 band (fee too high)
    candidate({ symbol: "D_YES.POLYMARKET", endsAt: Date.parse("2027-01-05T00:00:00Z") }), // ends < 2027-01-10
    candidate({ symbol: "E_YES.POLYMARKET", endsAt: NOW + 7 * 86_400_000 }), // < 8 days out
    candidate({ symbol: "F_YES.POLYMARKET", bid: 0, ask: 0, mid: 0 }), // no book
    candidate({ symbol: "BTC-PERP.HYPERLIQUID" }), // wrong class
  ];
  assert.equal(selectUniverse(cases, NOW).length, 0);
});

test("selectUniverse takes one side per event: the favourite", () => {
  const yes = candidate({ bid: 0.89, ask: 0.91, mid: 0.9 });
  const no = candidate({
    symbol: "WILL_IT_RAIN_NO.POLYMARKET",
    side: "NO",
    token: "222",
    bid: 0.09,
    ask: 0.11,
    mid: 0.1,
  });
  const picks = selectUniverse([no, yes], NOW);
  assert.equal(picks.length, 1);
  assert.equal(picks[0].side, "YES");
});

test("selectUniverse sorts by volume and caps at maxPositions", () => {
  const many = Array.from({ length: 20 }, (_, i) =>
    candidate({
      symbol: `EVENT_${i}_YES.POLYMARKET`,
      slug: `event-${i}`,
      token: String(1000 + i),
      volume24hr: i * 1000,
    })
  );
  const picks = selectUniverse(many, NOW);
  assert.equal(picks.length, CONFIG.maxPositions);
  assert.equal(picks[0].volume24hr, 19_000);
  assert.ok(picks[0].volume24hr > picks[picks.length - 1].volume24hr);
});

// ---------- momentum ----------

test("momentumOk allows entry with no tape (initial basket)", () => {
  assert.equal(momentumOk([], 0.8).ok, true);
  assert.equal(momentumOk([{ t: NOW, price: 0.8 }], 0.8).ok, true);
});

test("momentumOk blocks a price falling through its short MA", () => {
  const samples = [0.86, 0.85, 0.84, 0.83].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(samples, 0.8).ok, false);
});

test("momentumOk allows flat or rising tape", () => {
  const flat = [0.81, 0.81, 0.81].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(flat, 0.81).ok, true);
  const rising = [0.78, 0.79, 0.8].map((price, i) => ({ t: NOW + i, price }));
  assert.equal(momentumOk(rising, 0.81).ok, true);
});

// ---------- sizing ----------

test("trancheNotional: 1% of equity per contract, no second tranche", () => {
  const base = { equity: 100_000, positionValue: 0, grossValue: 0, openPositions: 0, isNew: true };
  assert.equal(trancheNotional(base), 1_000);
});

test("trancheNotional honours per-contract and gross caps", () => {
  // Per-contract cap 1%: already holding 0.5% -> only 0.5% room.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 500, grossValue: 500, openPositions: 1, isNew: false }),
    500
  );
  // Gross cap 12%: at 11% -> exactly the 1% want.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 11_000, openPositions: 11, isNew: true }),
    1_000
  );
  // Gross full -> 0.
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 12_000, openPositions: 12, isNew: false }),
    0
  );
});

test("trancheNotional refuses a 13th position", () => {
  assert.equal(
    trancheNotional({ equity: 100_000, positionValue: 0, grossValue: 0, openPositions: 12, isNew: true }),
    0
  );
});

test("initial basket fits the gross cap: 12 x 1% = 12%", () => {
  let gross = 0;
  for (let i = 0; i < 12; i++) {
    const n = trancheNotional({
      equity: 100_000,
      positionValue: 0,
      grossValue: gross,
      openPositions: i,
      isNew: true,
    });
    assert.equal(n, 1_000);
    gross += n;
  }
  assert.equal(gross, 12_000);
});

test("estimatedFee follows 0.05 * qty * p * (1-p) per side", () => {
  // p = 0.90: ~0.5% of notional. qty 1000, notional $900, fee $4.50.
  assert.ok(Math.abs(estimatedFee(1000, 0.9) - 4.5) < 1e-9);
  // p = 0.71: ~1.45% of notional (the v1 trap). Notional $710, fee $10.295.
  assert.ok(Math.abs(estimatedFee(1000, 0.71) - 10.295) < 1e-9);
  assert.equal(estimatedFee(0, 0.9), 0);
  assert.equal(estimatedFee(1000, 0), 0);
  assert.equal(estimatedFee(1000, 1), 0);
  // Full v2 basket entry fees: 12 x $1,000 at p=0.90 is ~$60, ~0.06% of
  // $100k equity (v1 paid ~$233 on entry alone).
  const qty = qtyForNotional(1_000, 0.9);
  const basketFee = 12 * estimatedFee(qty, 0.9);
  assert.ok(basketFee > 55 && basketFee < 65, `basket fee ${basketFee}`);
});

test("qtyForNotional floors to increment and respects min_qty", () => {
  assert.equal(qtyForNotional(1_000, 0.9), 1111.11); // floor(1111.111..)
  assert.equal(qtyForNotional(3, 0.8), 0); // 3.75 contracts < min 5
  assert.equal(qtyForNotional(4, 0.8), 5); // exactly min
  assert.equal(qtyForNotional(0, 0.8), 0);
  assert.equal(qtyForNotional(1_000, 0), 0);
});

test("sellQty: full close exact, partial floored", () => {
  assert.equal(sellQty(3658.53, 1), "3658.53");
  assert.equal(sellQty(3658.53, 0.5), "1829.26");
  assert.equal(sellQty(0, 1), null);
});

// ---------- exits ----------

test("positionExit stop: -0.15 from entry or below 0.65, otherwise hold", () => {
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.75 }).exit, true); // -0.15
  assert.equal(positionExit({ entryPrice: 0.78, price: 0.64 }).exit, true); // below 0.65
  // V1 exited at -0.07; v2 holds through ordinary favourite noise.
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.8 }).exit, false);
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.76 }).exit, false);
  assert.equal(positionExit({ entryPrice: 0.85, price: 0.7 }).exit, true); // -0.15 at band edge
});

test("positionExit take profit: 0.985 only, no gain-based exit", () => {
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.985 }).exit, true);
  assert.equal(positionExit({ entryPrice: 0.9, price: 0.98 }).exit, false);
  assert.equal(positionExit({ entryPrice: 0.85, price: 0.96 }).exit, false); // +0.11 but held
});

// ---------- risk gates ----------

const gateBase = {
  now: NOW,
  equity: 100_000,
  dayOpenEquity: 100_000,
  peakEquity: 100_000,
  roundTripsToday: 0,
  roundTripsTotal: 0,
  halted: false,
};

test("riskGates: quiet day allows entries", () => {
  const g = riskGates(gateBase);
  assert.equal(g.flatAll, false);
  assert.equal(g.noNewEntries, false);
});

test("riskGates: daily loss -0.35% blocks entries but NEVER flattens", () => {
  const g = riskGates({ ...gateBase, equity: 99_650 });
  assert.equal(g.flatAll, false); // positions held (v1 flatten lesson)
  assert.equal(g.noNewEntries, true);
});

test("riskGates: daily profit does not flatten or block (hold the basket)", () => {
  for (const equity of [100_500, 100_800, 101_500]) {
    const g = riskGates({ ...gateBase, equity });
    assert.equal(g.flatAll, false);
    assert.equal(g.noNewEntries, false);
  }
});

test("riskGates: drawdown -0.8% blocks entries for the window, no flatten", () => {
  const g = riskGates({ ...gateBase, equity: 99_200, dayOpenEquity: 99_200 });
  assert.equal(g.halted, true);
  assert.equal(g.noNewEntries, true);
  assert.equal(g.flatAll, false); // held positions ride to stop/TP/flat-by
  // Even daily loss + drawdown together never flatten before flat-by.
  const both = riskGates({ ...gateBase, equity: 98_000 });
  assert.equal(both.flatAll, false);
  assert.equal(both.noNewEntries, true);
});

test("riskGates: round-trip caps and window times", () => {
  assert.equal(riskGates({ ...gateBase, roundTripsToday: 4 }).noNewEntries, true);
  assert.equal(riskGates({ ...gateBase, roundTripsTotal: 16 }).noNewEntries, true);
  const late = riskGates({ ...gateBase, now: Date.parse("2027-01-02T13:00:00Z") });
  assert.equal(late.noNewEntries, true);
  assert.equal(late.flatAll, false);
  const flat = riskGates({ ...gateBase, now: Date.parse("2027-01-02T20:00:00Z") });
  assert.equal(flat.flatAll, true);
});

// ---------- pending orders ----------

test("pendingBlocks blocks inside the window, frees after expiry", () => {
  const pending = { "A_YES.POLYMARKET": { side: "buy", at: NOW } };
  assert.equal(pendingBlocks(pending, "A_YES.POLYMARKET", NOW + 60_000), true);
  assert.equal(pendingBlocks(pending, "A_YES.POLYMARKET", NOW + CONFIG.pendingBlockMs), false);
  assert.equal(pendingBlocks(pending, "B_YES.POLYMARKET", NOW), false);
});

test("reconcilePending: buy fills when held, sell fills when flat", () => {
  const pending = {
    "A_YES.POLYMARKET": { side: "buy", at: NOW },
    "B_YES.POLYMARKET": { side: "sell", at: NOW },
    "C_YES.POLYMARKET": { side: "buy", at: NOW },
  };
  const held = new Map([["A_YES.POLYMARKET", 100]]);
  const { cleared, pending: still } = reconcilePending(pending, held, NOW + 60_000);
  const bySymbol = Object.fromEntries(cleared.map((c) => [c.symbol, c.outcome]));
  assert.equal(bySymbol["A_YES.POLYMARKET"], "filled");
  assert.equal(bySymbol["B_YES.POLYMARKET"], "filled");
  assert.deepEqual(Object.keys(still), ["C_YES.POLYMARKET"]);
});

test("reconcilePending: unfilled buy expires after the block window", () => {
  const pending = { "A_YES.POLYMARKET": { side: "buy", at: NOW } };
  const { cleared, pending: still } = reconcilePending(pending, new Map(), NOW + CONFIG.pendingBlockMs);
  assert.equal(cleared[0].outcome, "expired");
  assert.deepEqual(still, {});
});

// ---------- order shape, tags, bind ----------

test("buildRaceOrder is a prediction market order without position_effect", () => {
  const order = buildRaceOrder({ symbol: "A_YES.POLYMARKET", side: "buy", qty: 3658.53 });
  assert.deepEqual(order, {
    client_order_id: "dry-run",
    symbol: "A_YES.POLYMARKET",
    asset_class: "prediction",
    side: "buy",
    type: "market",
    qty: "3658.53",
    time_in_force: "gtc",
  });
  assert.throws(() => buildRaceOrder({ symbol: "BTC-PERP.HYPERLIQUID", side: "buy", qty: 1 }));
  assert.throws(() => buildRaceOrder({ symbol: "A_YES.POLYMARKET", side: "buy", qty: 0 }));
});

test("clientOrderId tags mf1.<commit8>.<seq> and validates inputs", () => {
  assert.equal(clientOrderId("ae264102", 1), "mf1.ae264102.1");
  assert.equal(clientOrderId("0123abcd", 42), "mf1.0123abcd.42");
  assert.throws(() => clientOrderId("XYZ", 1));
  assert.throws(() => clientOrderId("ae264102", 0));
});

test("bindNonce is deterministic, well-formed, slug-sensitive", () => {
  const a = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  const b = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  const c = bindNonce("predicted-perps-week-01", "acct-1", "agt_1");
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.throws(() => bindNonce("", "acct-1", "agt_1"));
});

test("buildBindOrder defaults to the official starter order", () => {
  const nonce = bindNonce("predicted-predictions-week-01", "acct-1", "agt_1");
  assert.deepEqual(buildBindOrder({}, nonce), {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  });
  assert.throws(() => buildBindOrder({ BIND_LIMIT_PRICE: "5000" }, nonce), /refusing/);
  assert.equal(
    buildBindOrder({ BIND_LIMIT_PRICE: "5000", BIND_ALLOW_HIGH_LIMIT: "1" }, nonce).limit_price,
    "5000"
  );
  assert.throws(() => buildBindOrder({}, "not-a-nonce"));
});

test("liveGuard requires LIVE=1, key, and valid COMMIT8", () => {
  assert.equal(liveGuard({}).live, false);
  assert.equal(liveGuard({ LIVE: "1", CT_API_KEY: "k", COMMIT8: "ae264102" }).live, true);
  assert.equal(liveGuard({ LIVE: "1", PREDICTED_API_KEY: "k", COMMIT8: "ae264102" }).live, true);
  assert.equal(liveGuard({ LIVE: "1", CT_API_KEY: "k", COMMIT8: "nope" }).live, false);
  assert.equal(liveGuard({ CT_API_KEY: "k", COMMIT8: "ae264102" }).live, false);
});

// ---------- symbol mapping ----------

test("contractSymbol builds venue symbols from slugs", () => {
  assert.equal(contractSymbol("will-it-rain", "YES", "111"), "WILL_IT_RAIN_YES.POLYMARKET");
  assert.equal(contractSymbol("Will It Rain?!", "NO", "222"), "WILL_IT_RAIN_NO.POLYMARKET");
  assert.equal(isPredictionSymbol("WILL_IT_RAIN_YES.POLYMARKET"), true);
  assert.equal(isPredictionSymbol("BTC-USD"), false);
  assert.equal(eventKey("WILL_IT_RAIN_YES.POLYMARKET"), "WILL_IT_RAIN");
});

test("contractSymbol truncates long slugs with a hash, fitting 64 chars", () => {
  const slug = "a-very-long-polymarket-question-slug-that-goes-on-and-on-and-on-forever";
  const symbol = contractSymbol(slug, "YES", "999");
  assert.ok(symbol.length <= 64);
  assert.ok(symbol.endsWith("_YES.POLYMARKET"));
  // Deterministic for the same token, different for another token.
  assert.equal(symbol, contractSymbol(slug, "YES", "999"));
  assert.notEqual(symbol, contractSymbol(slug, "YES", "888"));
});

// ---------- gamma parsing ----------

function gammaMarket(overrides = {}) {
  return {
    slug: "will-it-rain",
    question: "Will it rain?",
    active: true,
    closed: false,
    volume24hr: 123_456,
    endDate: "2027-02-01T00:00:00Z",
    outcomes: '["Yes", "No"]',
    outcomePrices: '["0.90", "0.10"]',
    clobTokenIds: '["111", "222"]',
    ...overrides,
  };
}

test("candidatesFromGamma maps both sides with tokens and indicative prices", () => {
  const candidates = candidatesFromGamma([gammaMarket()]);
  assert.equal(candidates.length, 2);
  const yes = candidates.find((c) => c.side === "YES");
  assert.equal(yes.symbol, "WILL_IT_RAIN_YES.POLYMARKET");
  assert.equal(yes.token, "111");
  assert.equal(yes.indicativePrice, 0.9);
  assert.equal(yes.endsAt, FAR_END);
});

test("candidatesFromGamma matches tokens by outcome label, not position", () => {
  const candidates = candidatesFromGamma([
    gammaMarket({
      outcomes: '["No", "Yes"]',
      outcomePrices: '["0.10", "0.90"]',
      clobTokenIds: '["222", "111"]',
    }),
  ]);
  const yes = candidates.find((c) => c.side === "YES");
  assert.equal(yes.token, "111");
  assert.equal(yes.indicativePrice, 0.9);
});

test("candidatesFromGamma skips non-Yes/No outcomes and closed markets", () => {
  assert.equal(
    candidatesFromGamma([gammaMarket({ outcomes: '["Team A", "Team B"]' })]).length,
    0
  );
  assert.equal(candidatesFromGamma([gammaMarket({ closed: true })]).length, 0);
  assert.equal(candidatesFromGamma([gammaMarket({ clobTokenIds: '["111"]' })]).length, 0);
});

test("prefilterCandidates keeps near-band, far-ending, most liquid first", () => {
  const candidates = candidatesFromGamma([
    gammaMarket({ slug: "cheap", indicativePrice: undefined, outcomePrices: '["0.40", "0.60"]' }),
    gammaMarket({ slug: "soon", endDate: "2027-01-05T00:00:00Z" }),
    gammaMarket({ slug: "good", volume24hr: 10 }),
    gammaMarket({ slug: "better", volume24hr: 999_999 }),
  ]);
  const shortlist = prefilterCandidates(candidates, NOW);
  const slugs = shortlist.map((c) => c.slug);
  assert.ok(!slugs.includes("cheap"));
  assert.ok(!slugs.includes("soon"));
  assert.equal(slugs[0], "better");
});

test("attachBooks drops candidates without a book", () => {
  const candidates = candidatesFromGamma([gammaMarket()]);
  const books = new Map([["111", { bid: 0.89, ask: 0.91, mid: 0.9 }]]);
  const priced = attachBooks(candidates, books);
  assert.equal(priced.length, 1);
  assert.equal(priced[0].side, "YES");
  assert.ok(Math.abs(priced[0].spread - 0.02) < 1e-9);
});
