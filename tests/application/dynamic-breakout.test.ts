import assert from "node:assert/strict";
import test from "node:test";
import type { Candle } from "../../src/modules/market/domain/Candle";
import { advanceDynamicSetup, defaultDynamicBreakout, dynamicEntryReason, dynamicExit, isDynamicBreakoutConfig }
  from "../../src/modules/strategy/domain/DynamicBreakoutRetest";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "../../src/modules/strategy/domain/StrategyDefinition";
import { runHistoricalBacktest } from "../../src/modules/bot/domain/HistoricalBacktestRunner";
import { createBacktestPortfolio } from "../../src/modules/bot/domain/BacktestPortfolio";
import { advancePaperTest, type PaperAdvanceInput } from "../../src/modules/paper/domain/AdvancePaperTest";

const interval = 900_000;
const t = Date.parse("2026-12-24T08:00:00Z");
const at = (i: number) => new Date(t + interval * i);
function k(i: number, open: string, high: string, low: string, close: string): Candle {
  return { id: String(i), pairSymbol: "ETHUSDC", interval: "15m", openTime: at(i),
    closeTime: new Date(at(i + 1).getTime() - 1), open, high, low, close,
    volume: "10", quoteVolume: "1000", trades: 1, source: "BINANCE", receivedAt: at(i + 1), isClosed: true };
}
const history = [
  k(0, "99", "100", "98", "99"), k(1, "99", "100", "98", "98"),
  k(2, "101", "103", "101", "102"), k(3, "102", "103.5", "99", "101"),
  k(4, "100.5", "108", "100", "107.5"), k(5, "108", "109", "107", "108"),
];
const config = { ...defaultDynamicBreakout, lookbackCandles: 2, atrPeriod: 2, expiryCandles: 2 };
const rule = { indicator: "RSI", period: 14, operator: "GT", value: 30 } as const;
const definition: StrategyDefinitionV1 = { schemaVersion: 1, name: "ATR breakout", dynamicBreakout: config,
  entry: rule, exit: rule };
const execution = { assignedBudget: "100", amountPerPosition: "10", feeRate: "0", slippageRate: "0" };

test("dynamic level ignores the breakout candle high; ATR includes the previous close gap and locks on breakout", () => {
  const signal = advanceDynamicSetup(config, null, history, 2)!;
  assert.equal(signal.entryLow, "100");
  assert.equal(signal.atr, "3.5");
  assert.equal(signal.entryHigh, "100.875");
  assert.equal(signal.stopLoss, "96.5");
  assert.equal(signal.takeProfit, "107");
  assert.equal(dynamicEntryReason(config, signal, at(3), "100.5"), "WAITING_FOR_RETEST");
  const retest = advanceDynamicSetup(config, signal, history, 3)!;
  assert.deepEqual(retest, { ...signal, retestAt: at(4).getTime() });
  assert.equal(dynamicEntryReason(config, retest, at(4), "100.876"), "OUTSIDE_ENTRY_BAND");
  assert.equal(dynamicEntryReason(config, retest, at(4), "100.875"), "BREAKOUT_RETEST_CONFIRMED");
  assert.equal(dynamicEntryReason(config, retest, at(6), "100.5"), "WAITING_FOR_BREAKOUT");
  const renewed = advanceDynamicSetup(config, retest, history, 4);
  assert.notEqual(renewed?.breakoutAt, retest.breakoutAt, "target hit invalidates the old setup");
  assert.equal(renewed?.retestAt, null, "a new breakout still needs a later retest");
  assert.equal(advanceDynamicSetup(config, signal, [history[0], history[2], history[3]], 2), null, "gap fails closed");
  assert.equal(advanceDynamicSetup(config, null, history, 1), null, "prior candle warmup required");
});

test("validates config and prevents enabling two templates", () => {
  assert.equal(validateStrategyDefinition(definition).ok, true);
  assert.equal(isDynamicBreakoutConfig({ ...config, atrPeriod: 0 }), false);
  assert.equal(isDynamicBreakoutConfig({ ...config, entryAtr: "2" }), false);
  assert.equal(isDynamicBreakoutConfig({ ...config, expiryCandles: 101 }), false);
  assert.equal(validateStrategyDefinition({ ...definition, breakoutRetest: {} }).ok, false);
});

test("backtest checks the next open against the locked entry band and never fills the retest close", () => {
  const run = (candles: Candle[]) => runHistoricalBacktest({
    definition, execution, candles, backtestFrom: at(2), backtestTo: at(5),
  });
  const result = run(history);
  assert.deepEqual(result.fills.map(f => [f.side, f.price, f.filledAt]), [
    ["BUY", "100.5", at(4).toISOString()], ["SELL", "108", at(5).toISOString()],
  ]);
  assert.equal(result.fills[0].decisionCandleId, "3");
  const missed = run([...history.slice(0, 4), { ...history[4], open: "101" }, history[5]]);
  assert.equal(missed.fills.length, 0);
  assert.equal(missed.decisions.find(d => d.candleId === "3")?.executionReason, "OUTSIDE_ENTRY_BAND");
});

test("paper uses current ask, persists levels, and exits on bid even when closed candles are unavailable", () => {
  const base: PaperAdvanceInput = {
    definition, status: "ACTIVE", settings: execution, maxOpenPositions: 2, timeframe: "15m",
    activatedAt: at(2), lastCandleOpenTime: null, portfolio: createBacktestPortfolio(execution), state: {},
    candles: history.slice(0, 4), quote: { bid: "100.9", ask: "101", observedAt: at(4) }, positionId: () => "lot",
  };
  const skipped = advancePaperTest(base);
  assert.ok(skipped.processed);
  assert.equal(skipped.opened.length, 0);
  const bought = advancePaperTest({ ...base, state: skipped.state, lastCandleOpenTime: skipped.lastCandleOpenTime,
    quote: { bid: "100.4", ask: "100.5", observedAt: new Date(at(4).getTime() + 5000) } });
  assert.ok(bought.processed);
  assert.equal(bought.opened[0].entryPrice, "100.5");
  assert.equal(bought.state.dynamicPositionLevels?.lot.takeProfit, "107");
  const exited = advancePaperTest({ ...base, state: bought.state, portfolio: bought.portfolio,
    status: "EXIT_ONLY", candles: [], quote: { bid: "107", ask: "107.1", observedAt: new Date(at(4).getTime() + 10000) } });
  assert.ok(exited.processed);
  assert.deepEqual(exited.exits, [{ id: "lot", reason: "TAKE_PROFIT" }]);
  assert.equal(exited.status, "INACTIVE");
  assert.deepEqual(exited.state.dynamicPositionLevels, {});
});

const atrRules: StrategyDefinitionV1 = {
  schemaVersion: 1, name: "ATR rules",
  entry: { all: [{ indicator: "BREAKOUT_RETEST_ATR", breakoutLookbackCandles: 2,
    retestWindowCandles: 2, atrPeriod: 2, entryMinAtrOffset: 0.1, entryMaxAtrOffset: 0.25 }] },
  exit: { indicator: "BREAKOUT_ATR_DISTANCE", operator: "GTE", value: 2 },
};

test("ATR exits need an unambiguous entry setup", () => {
  assert.equal(validateStrategyDefinition(atrRules).ok, true);
  assert.equal(validateStrategyDefinition({ ...atrRules, entry: rule }).ok, false);
  assert.equal(validateStrategyDefinition({ ...atrRules, entry: { any: [atrRules.entry, rule] } }).ok, false);
  assert.equal(validateStrategyDefinition({ ...atrRules, exit: atrRules.entry }).ok, false);
});

test("ATR rule works as a composable historical entry and keeps breakout and fill references distinct", () => {
  const candles = [...history.slice(0, 4), { ...history[4], close: "107.25" }, history[5]];
  const run = (def: StrategyDefinitionV1) => runHistoricalBacktest({
    definition: def, execution, candles, backtestFrom: at(2), backtestTo: at(5),
  });
  assert.deepEqual(run(atrRules).fills.map(({ side, price }) => [side, price]), [["BUY", "100.5"], ["SELL", "108"]]);
  assert.deepEqual(run({ ...atrRules, exit: { indicator: "POSITION_RETURN_ATR", operator: "GTE", value: 2 } })
    .fills.map(({ side }) => side), ["BUY"]);
});

test("paper ATR entry waits for an executable quote, and persists the matched setup per lot", () => {
  const base: PaperAdvanceInput = {
    definition: atrRules, status: "ACTIVE", settings: execution, maxOpenPositions: 2, timeframe: "15m",
    activatedAt: at(2), lastCandleOpenTime: null, portfolio: createBacktestPortfolio(execution), state: {},
    candles: history.slice(0, 4), quote: { bid: "100.9", ask: "101", observedAt: at(4) }, positionId: () => "lot",
  };
  const skipped = advancePaperTest(base);
  assert.ok(skipped.processed);
  assert.equal(skipped.opened.length, 0);
  const bought = advancePaperTest({ ...base, state: skipped.state, lastCandleOpenTime: skipped.lastCandleOpenTime,
    quote: { bid: "100.4", ask: "100.5", observedAt: new Date(at(4).getTime() + 5000) } });
  assert.ok(bought.processed);
  assert.equal(bought.opened[0].entryPrice, "100.5");
  assert.equal(bought.state.dynamicPositionLevels?.lot.breakoutLevel, "100");
  assert.equal(bought.state.dynamicPositionLevels?.lot.atr, "3.5");
});

test("minute backtest and Paper Test execute a position exit between signal candles", async () => {
  const { runMinuteBacktest } = await import("@/src/modules/bot/domain/MinuteBacktestRunner");
  const candles = [k(0, "90", "91", "89", "90"), k(1, "90", "100", "90", "100")];
  const definition: StrategyDefinitionV1 = { schemaVersion: 1, name: "Minute parity",
    entry: { indicator: "RSI", period: 1, operator: "GT", value: 50 },
    exit: { indicator: "POSITION_RETURN_PCT", operator: "GTE", value: 2 },
  };
  const entryMinute = new Date(+at(2) - 60_000);
  const prices = [{ openTime: entryMinute, close: "100" }, { openTime: at(2), close: "103" }];
  async function* readPrices() { yield* prices; }
  const input = { definition, candles, execution, backtestFrom: entryMinute,
    backtestTo: new Date(+at(2) + 59_999), includeFullTimeline: true };
  const backtest = await runMinuteBacktest(input, readPrices());
  const step = (index: number, previous?: ReturnType<typeof advancePaperTest>) => {
    const minute = prices[index];
    const quote = { bid: minute.close, ask: minute.close, observedAt: new Date(+minute.openTime + 60_000) };
    return advancePaperTest({ definition, candles, quote, activatedAt: entryMinute,
      minuteExecution: { openTime: minute.openTime }, status: "ACTIVE", maxOpenPositions: 5, timeframe: "15m",
      settings: execution, portfolio: previous?.processed ? previous.portfolio : createBacktestPortfolio(execution),
      state: previous?.processed ? previous.state : {}, lastCandleOpenTime: previous?.processed ? previous.lastCandleOpenTime : null,
      positionId: () => "position:1",
    });
  };
  const buy = step(0);
  assert.ok(buy.processed);
  const sell = step(1, buy);
  assert.ok(sell.processed);
  assert.deepEqual(backtest.fills.map(({ side, price }) => [side, price]), [["BUY", "100"], ["SELL", "103"]]);
  assert.deepEqual(backtest.fills.map(({ decisionCandleId: _id, ...fill }) => fill), [...buy.fills, ...sell.fills]);
  assert.equal(backtest.portfolio.cash, sell.portfolio.cash);
});

test("dynamic template supports clearing either cutoff and timezone", () => {
  const { entryCutoff: _entry, exitCutoff: _exit, timeZone: _zone, ...optional } = config;
  assert.equal(validateStrategyDefinition({ ...definition, dynamicBreakout: optional }).ok, true);
  assert.equal(validateStrategyDefinition({ ...definition, dynamicBreakout: {
    ...optional, entryCutoff: "", exitCutoff: "", timeZone: "",
  } }).ok, true);
  const setup = advanceDynamicSetup(optional, null, history, 2)!;
  const late = new Date("2026-12-25T23:00:00Z");
  assert.notEqual(dynamicEntryReason(optional, setup, late), "ENTRY_CUTOFF");
  assert.equal(dynamicExit(optional, setup, "101", late, at(2)), null);
  assert.equal(dynamicExit(optional, setup, "107", late, at(2)), "TAKE_PROFIT");
  assert.equal(dynamicExit({ ...optional, exitCutoff: "20:00" }, setup, "101", late, at(2)), "TIME_EXIT");
  assert.equal(dynamicEntryReason({ ...optional, entryCutoff: "20:00" }, setup, late), "ENTRY_CUTOFF");
});

test("template and ATR rules match minute fills with target invalidation and once-per-setup", async () => {
  const { runMinuteBacktest } = await import("@/src/modules/bot/domain/MinuteBacktestRunner");
  const ruleDefinition: StrategyDefinitionV1 = { ...atrRules, entryPolicy: { trigger: "ONCE_PER_SETUP" },
    entry: { indicator: "BREAKOUT_RETEST_ATR", breakoutLookbackCandles: 2, retestWindowCandles: 2,
      atrPeriod: 2, entryMinAtrOffset: 0, entryMaxAtrOffset: 0.25, invalidateAtAtrOffset: 2 },
    exit: { any: [{ indicator: "BREAKOUT_ATR_DISTANCE", operator: "LTE", value: -1 },
      { indicator: "BREAKOUT_ATR_DISTANCE", operator: "GTE", value: 2 }] },
  };
  assert.equal(validateStrategyDefinition(ruleDefinition).ok, true);
  assert.equal(validateStrategyDefinition({ ...ruleDefinition, entry: rule, exit: rule }).ok, false);
  const run = (def: StrategyDefinitionV1, hitBeforeRetest: boolean) => {
    async function* prices() {
      for (let i = 0; i < 32; i++) {
        yield { openTime: new Date(+at(2) + i * 60_000),
          close: i === 30 ? "100.5" : i === 31 ? "108" : i === 16 && hitBeforeRetest ? "107" : "102" };
      }
    }
    return runMinuteBacktest({ definition: def, execution, candles: history,
      backtestFrom: at(2), backtestTo: new Date(+at(2) + 32 * 60_000 - 1) }, prices());
  };
  for (const hit of [false, true]) {
    const template = await run(definition, hit);
    const indicator = await run(ruleDefinition, hit);
    assert.deepEqual(indicator.fills, template.fills);
    assert.deepEqual(indicator.fills.map(({ side, price }) => [side, price]), hit ? [] : [["BUY", "100.5"], ["SELL", "108"]]);
  }
});
