import Big from "big.js";
import { advancePaperTest, type PaperWorkerState, type PaperAdvanceInput } from "@/src/modules/paper/domain/AdvancePaperTest";
import { dynamicWarmup } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import { requiredCandles } from "@/src/modules/strategy/application/EvaluateStrategyForClosedCandleUseCase";
import type { ConditionEvaluationContext } from "@/src/modules/strategy/domain/ConditionEvaluator";
import { MARKET_INTERVAL_MILLISECONDS } from "@/src/shared/domain/MarketInterval";
import type { WindowIndicatorCache } from "@/src/modules/strategy/domain/TechnicalIndicators";
import { createMinuteStrategyEvaluator, type StrategyPositionContext } from "@/src/modules/strategy/domain/StrategyEngine";
import { MINUTE_MS } from "@/src/modules/market/backtest/retention";
import type { MinutePrice } from "@/src/modules/market/backtest/MinutePrices";
import { createBacktestEquityMarker, createBacktestPortfolio, snapshotBacktestPortfolio } from "./BacktestPortfolio";
import type { HistoricalBacktestDecision, HistoricalBacktestEvent, HistoricalBacktestInput,
  HistoricalBacktestResult, HistoricalBacktestSnapshot } from "./HistoricalBacktestRunner";

export const DEFAULT_BACKTEST_MAX_OPEN_POSITIONS = 5;

export async function runMinuteBacktest(input: HistoricalBacktestInput & { maxOpenPositions?: number; windowIndicatorCache?: WindowIndicatorCache },
  prices: AsyncIterable<MinutePrice>) {
  const { candles, definition, execution } = input;
  if (!candles.length) throw new Error("No strategy candles available for the backtest.");
  const lookback = definition.dynamicBreakout ? dynamicWarmup(definition.dynamicBreakout) + 1 :
    Math.max(requiredCandles(definition.entry), requiredCandles(definition.exit));
  // The fixed-price template needs to retain its breakout and retest across a session.
  const historySize = definition.breakoutRetest ? 1000 : Math.max(lookback, 2);
  let portfolio = createBacktestPortfolio(execution);
  const closed: typeof portfolio.closedPositions = [];
  let state: PaperWorkerState = {};
  let lastCandleOpenTime: Date | null = null;
  let index = -1;
  let ordinal = 0;
  let peak = new Big(portfolio.initialCash);
  let previousEquity: Big | undefined;
  const markEquity = createBacktestEquityMarker();
  let maximumDrawdown = new Big(0);
  const snapshots: HistoricalBacktestSnapshot[] = [];
  const fills: HistoricalBacktestResult["fills"] = [];
  const events: HistoricalBacktestEvent[] = [];
  const decisions = new Map<string, { decision: HistoricalBacktestDecision; occurredAt: string }>();
  const evaluatedCandleIds = new Set<string>();
  const actionCounts = { BUY: 0, SELL: 0, HOLD: 0 };
  const total = Math.floor(+input.backtestTo / MINUTE_MS) - Math.ceil(+input.backtestFrom / MINUTE_MS) + 1;
  let processed = 0;
  const candleEvaluations: NonNullable<ConditionEvaluationContext["candleEvaluations"]> = new Map();
  const intervalMs = MARKET_INTERVAL_MILLISECONDS[candles[0].interval];
  const evaluate = definition.dynamicBreakout || definition.breakoutRetest ? undefined : createMinuteStrategyEvaluator(definition);
  let window = candles.slice(0, 0);
  let backtestWindow: PaperAdvanceInput["backtestWindow"];
  let lastMark: { candleId: string; observedAt: Date; price: string } | undefined;
  for await (const minute of prices) {
    const observedAt = new Date(+minute.openTime + MINUTE_MS);
    const previousIndex = index;
    while (index + 1 < candles.length && candles[index + 1].closeTime < observedAt) index++;
    const candle = candles[index];
    const newSignal = previousIndex !== index;
    if (newSignal) {
      candleEvaluations.clear();
      window = candles.slice(Math.max(0, index - historySize + 1), index + 1);
      backtestWindow = {
        continuous: window.every((c, i) => i === 0 || +c.openTime === +window[i - 1].openTime + intervalMs),
        lookback, evaluationCandles: window.length === lookback ? window : window.slice(-lookback),
        evaluate, windowIndicatorCache: input.windowIndicatorCache,
      };
    }
    const next = advancePaperTest({
      definition, settings: execution, status: "ACTIVE", timeframe: candles[0].interval,
      activatedAt: input.backtestFrom, lastCandleOpenTime, maxOpenPositions: input.maxOpenPositions ?? DEFAULT_BACKTEST_MAX_OPEN_POSITIONS,
      candleEvaluations, backtestWindow, candles: window,
      quote: { bid: minute.close, ask: minute.close, observedAt },
      minuteExecution: { openTime: minute.openTime }, portfolio, state, positionId: () => `position:${++ordinal}`,
    });
    if (!next.processed) continue;
    state = next.state;
    lastCandleOpenTime = next.lastCandleOpenTime;
    closed.push(...next.portfolio.closedPositions);
    portfolio = { ...next.portfolio, closedPositions: [] };
    const equity = markEquity(portfolio, minute.close);
    if (!previousEquity?.eq(equity)) {
      if (equity.gt(peak)) peak = equity;
      else if (equity.lt(peak)) {
        const drawdown = peak.minus(equity).div(peak).times(100);
        if (drawdown.gt(maximumDrawdown)) maximumDrawdown = drawdown;
      }
      previousEquity = equity;
    }
    lastMark = { candleId: candle?.id ?? candles[0].id, observedAt, price: minute.close };
    if (candle) {
      if (newSignal) evaluatedCandleIds.add(candle.id);
      if (newSignal || next.fills.length) {
        const capturedAt = observedAt.toISOString();
        const action = next.fills[0]?.side ?? "HOLD";
        actionCounts[action]++;
        if (input.includeFullTimeline || next.fills.length) {
          const condition = { type: "DYNAMIC_BREAKOUT" as const, matched: false,
            reasonCode: state.lastDecision ?? "HOLD", explanation: state.lastDecision ?? "HOLD",
            observedValues: {}, children: [] };
          const position: StrategyPositionContext = { hasOpenPositions: !!portfolio.openPositions.length,
            openPositionCount: portfolio.openPositions.length, exitFeeRate: execution.feeRate,
            positions: portfolio.openPositions.map(p => ({ id: p.id, entryPrice: p.entryPrice, quantity: p.quantity,
              entryCost: p.entryNotional, entryFees: p.entryFee, openedAt: p.openedAt })) };
          const evaluation = next.evaluated ?? { ...condition, action, policyReasons: [], position,
            evaluatedCandleId: candle.id, evaluatedCandleOpenTime: candle.openTime,
            positionExits: [], selectedPositionIds: next.exits.map(exit => exit.id), entry: condition, exit: condition };
          if (!decisions.has(candle.id) || next.fills.length) decisions.set(candle.id, {
            decision: { candleId: candle.id, evaluation: { ...evaluation, action },
              executionOutcome: action === "BUY" ? "ENTRY_RESERVED" : action === "SELL" ? "EXIT_SCHEDULED" : "HOLD",
              executionReason: state.lastDecision ?? "HOLD" },
            occurredAt: capturedAt,
          });
        }
        for (const fill of next.fills) {
          const linked = { ...fill, decisionCandleId: candle.id };
          fills.push(linked);
          events.push({ sequenceNumber: 0, eventType: fill.side === "BUY" ? "ENTRY_FILLED" : "POSITIONS_CLOSED",
            candleId: candle.id, occurredAt: capturedAt, payload: { fill: linked } });
        }
      }
    }
    processed++;
    if (input.includeFullTimeline && (newSignal || next.fills.length || processed === total)) {
      snapshots.push({ candleId: lastMark.candleId, capturedAt: observedAt.toISOString(),
        portfolio: snapshotBacktestPortfolio(portfolio, minute.close) });
    }
    if (processed % 1000 === 0 || processed === total) input.onProgress?.({
      phase: "EVALUATING", processedCandles: processed, totalCandles: total, percent: Math.round(processed / total * 100),
      currentCandleOpenTime: minute.openTime.toISOString(), decisions: { ...actionCounts },
    });
  }
  if (!input.includeFullTimeline && lastMark) {
    snapshots.push({ candleId: lastMark.candleId, capturedAt: lastMark.observedAt.toISOString(),
      portfolio: snapshotBacktestPortfolio(portfolio, lastMark.price) });
  }
  if (!snapshots.length) throw new Error("No 1-minute prices available for the backtest.");
  for (const { decision, occurredAt } of Array.from(decisions.values()))
    events.push({ sequenceNumber: 0, eventType: "DECISION_MADE", candleId: decision.candleId, occurredAt, payload: decision });
  events.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt) ||
    Number(right.eventType === "DECISION_MADE") - Number(left.eventType === "DECISION_MADE"));
  events.forEach((event, eventIndex) => { event.sequenceNumber = eventIndex + 1; });
  return { portfolio: { ...portfolio, closedPositions: closed }, snapshots, fills, events,
    decisions: Array.from(decisions.values(), ({ decision }) => decision),
    evaluatedCandleIds: Array.from(evaluatedCandleIds), actionCounts, maximumDrawdownPct: maximumDrawdown.toString() };
}
