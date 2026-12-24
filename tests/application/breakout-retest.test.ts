import assert from "node:assert/strict";
import test from "node:test";
import { breakoutRetestExit, evaluateBreakoutRetest, isBreakoutRetestConfig,
  type BreakoutCandle, type BreakoutRetestConfig } from "../../src/modules/strategy/domain/BreakoutRetest";
import { validateStrategyDefinition } from "../../src/modules/strategy/domain/StrategyDefinition";

const config: BreakoutRetestConfig = { entryLow: "100", entryHigh: "101", stopLoss: "98",
  takeProfit: "104", entryCutoff: "18:00", exitCutoff: "20:00", timeZone: "Europe/Budapest" };
const at = (time: string) => new Date(`2026-12-24T${time}:00+01:00`);
const candle = (time: string, open: string, low: string, close: string, high = "103"): BreakoutCandle =>
  ({ closeTime: at(time), isClosed: true, open, low, close, high });
const breakthrough = candle("09:00", "99", "99", "102");
const retest = candle("09:15", "102", "100", "100.50");

test("requires a different closed retest candle and current ask in the band", () => {
  assert.equal(evaluateBreakoutRetest(config, [breakthrough], "100.5", at("09:20")).reason, "WAITING_FOR_RETEST");
  assert.equal(evaluateBreakoutRetest(config, [breakthrough, retest], "101.01", at("09:20")).reason,
    "OUTSIDE_ENTRY_BAND");
  assert.deepEqual(evaluateBreakoutRetest(config, [breakthrough, retest], "101", at("09:20")),
    { canEnter: true, reason: "BREAKOUT_RETEST_CONFIRMED", retestCloseTime: retest.closeTime });
  assert.equal(evaluateBreakoutRetest(config, [breakthrough, retest], "100", at("09:14")).canEnter, false);
  assert.equal(evaluateBreakoutRetest(config, [breakthrough, { ...retest, isClosed: false }], "100", at("09:20")).canEnter, false);
});

test("invalidation and session rules prevent stale entries and expire positions", () => {
  const fall = candle("09:30", "101", "99", "99");
  const target = candle("09:30", "102", "100", "101", "104");
  for (const invalidator of [fall, target]) {
    assert.equal(evaluateBreakoutRetest(config, [breakthrough, retest, invalidator], "100", at("09:35")).canEnter, false);
  }
  assert.equal(evaluateBreakoutRetest(config, [breakthrough, retest], "100", at("18:00")).reason, "ENTRY_CUTOFF");
  assert.equal(breakoutRetestExit(config, "99", at("19:59")), null);
  assert.equal(breakoutRetestExit(config, "98", at("19:59")), "STOP_LOSS");
  assert.equal(breakoutRetestExit(config, "104", at("19:59")), "TAKE_PROFIT");
  assert.equal(breakoutRetestExit(config, "100", at("20:00")), "TIME_EXIT");
  assert.equal(breakoutRetestExit(config, "100", new Date("2026-12-25T10:00:00+01:00"), at("18:00")), "TIME_EXIT");
});

test("checks config ordering, precision, cutoffs and time zone", () => {
  assert.equal(isBreakoutRetestConfig(config), true);
  for (const patch of [{ stopLoss: "100" }, { entryHigh: "99" }, { takeProfit: "101" },
    { stopLoss: "1e-2" }, { entryCutoff: "25:00" }, { exitCutoff: "17:59" }, { timeZone: "not-a-zone" },
    { unsupported: true }]) assert.equal(isBreakoutRetestConfig({ ...config, ...patch }), false);
  const indicator = { indicator: "RSI", period: 14, operator: "GT", value: 30 };
  assert.equal(validateStrategyDefinition({ schemaVersion: 1, name: "Breakout / retest",
    breakoutRetest: config, entry: indicator, exit: indicator }).ok, true);
});
