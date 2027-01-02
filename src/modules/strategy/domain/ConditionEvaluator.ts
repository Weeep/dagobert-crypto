import Big from "big.js";
import type { Candle } from "@/src/modules/market";
import { calculateEma, calculateRsi, type HistoricalIndicatorCache, type WindowIndicatorCache } from "./TechnicalIndicators";
import {
  calculateCandleBodyChangePct,
  classifyCandleDirection,
  matchesCandleSequence,
} from "./CandleFacts";
import type { ComparisonOperator, StrategyCondition } from "./StrategyDefinition";
import type { StrategyPositionLotContext } from "./StrategyEngine";

export type ConditionObservedValues = Record<string, string | number | boolean | null | string[]>;
export type ConditionEvaluation = {
  type: "BREAKOUT_RETEST_ATR" | "BREAKOUT_ATR_DISTANCE" | "POSITION_RETURN_ATR" | "DYNAMIC_BREAKOUT" | "ALL" | "ANY" | "RSI" | "EMA_DISTANCE" | "EMA_DEVIATION_PCT" | "EMA_CROSS_CONFIRMATION" | "MARKET_REGIME" | "EMA_SLOPE" | "CANDLE_SEQUENCE" | "POSITION_RETURN_PCT" | "TRAILING_RETURN_PCT";
  matched: boolean;
  reasonCode: string;
  explanation: string;
  observedValues: ConditionObservedValues;
  children: ConditionEvaluation[];
};

export type ConditionEvaluationContext = {
  candles: readonly Candle[];
  /** Inclusive candle index used by validated historical evaluation. */
  endIndex?: number;
  indicatorCache?: HistoricalIndicatorCache;
  windowIndicatorCache?: WindowIndicatorCache;
  /** Shared only while the evaluation candle and its history window are identical. */
  candleEvaluations?: Map<StrategyCondition, ConditionEvaluation>;
  position?: StrategyPositionLotContext;
  exitFeeRate?: string;
  atrRetestReady?: boolean;
  executionPrice?: string;
};

const windowIndicator = (context: ConditionEvaluationContext, calculate: typeof calculateEma,
  candles: readonly Candle[], period: number) => context.windowIndicatorCache
  ? context.windowIndicatorCache(calculate, candles, period)
  : calculate(candles, period);

const endIndex = (context: ConditionEvaluationContext) => context.endIndex ?? context.candles.length - 1;
const availableCandles = (context: ConditionEvaluationContext) => endIndex(context) + 1;
const latestCandle = (context: ConditionEvaluationContext) => context.candles[endIndex(context)];
const trailingCandles = (context: ConditionEvaluationContext, count: number) => {
  const end = endIndex(context) + 1;
  return context.candles.slice(Math.max(0, end - count), end);
};
const historicalCandles = (context: ConditionEvaluationContext) =>
  context.endIndex === undefined ? context.candles : context.candles.slice(0, endIndex(context) + 1);

function compare(observed: number | string, expected: number, operator: ComparisonOperator): boolean {
  const left = new Big(observed);
  const right = new Big(expected);
  if (operator === "LT") return left.lt(right);
  if (operator === "LTE") return left.lte(right);
  if (operator === "GT") return left.gt(right);
  return left.gte(right);
}

function calculateNetReturn(position: StrategyPositionLotContext, close: string, exitFeeRate: string) {
  const quantity = new Big(position.quantity);
  const entryCost = new Big(position.entryCost);
  const entryFees = new Big(position.entryFees);
  const entryOutflow = entryCost.plus(entryFees);
  if (entryOutflow.lte(0)) throw new Error("position return requires positive fee-inclusive entry cost");
  const grossExitValue = quantity.times(close);
  const estimatedExitFee = grossExitValue.times(exitFeeRate);
  const netExitProceeds = grossExitValue.minus(estimatedExitFee);
  return { quantity, entryCost, entryFees, grossExitValue, estimatedExitFee, netExitProceeds,
    value: netExitProceeds.minus(entryOutflow).div(entryOutflow).times(100) };
}

const insufficient = (type: ConditionEvaluation["type"], required: number, available: number): ConditionEvaluation => ({
  type,
  matched: false,
  reasonCode: "INSUFFICIENT_HISTORY",
  explanation: `${type} requires ${required} closed candles, but only ${available} are available`,
  observedValues: { requiredCandles: required, availableCandles: available, observed: null },
  children: [],
});

const candleOnlyIndicators = new Set([
  "RSI", "EMA_DISTANCE", "EMA_DEVIATION_PCT", "EMA_CROSS_CONFIRMATION", "MARKET_REGIME", "EMA_SLOPE",
]);

function evaluateNode(condition: StrategyCondition, context: ConditionEvaluationContext): ConditionEvaluation {
  const cache = context.candleEvaluations;
  if (!cache || !("candleSequence" in condition ||
      ("indicator" in condition && candleOnlyIndicators.has(condition.indicator))))
    return evaluateNodeUncached(condition, context);
  const cached = cache.get(condition);
  if (cached) return cached;
  const evaluation = evaluateNodeUncached(condition, context);
  cache.set(condition, evaluation);
  return evaluation;
}

function evaluateNodeUncached(
  condition: StrategyCondition,
  context: ConditionEvaluationContext,
): ConditionEvaluation {
  if ("all" in condition || "any" in condition) {
    const type = "all" in condition ? "ALL" : "ANY";
    const conditions = "all" in condition ? condition.all : condition.any;
    const children = conditions.map((child) => evaluateNode(child, context));
    const matched = type === "ALL" ? children.every((child) => child.matched) : children.some((child) => child.matched);
    return {
      type,
      matched,
      reasonCode: `${type}_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `${type} group ${matched ? "matched" : "did not match"} (${children.filter((child) => child.matched).length}/${children.length})`,
      observedValues: { matchedChildren: children.filter((child) => child.matched).length, totalChildren: children.length },
      children,
    };
  }

  if ("indicator" in condition && condition.indicator === "RSI") {
    const crossing = condition.operator === "CROSS_ABOVE" || condition.operator === "CROSS_BELOW";
    const required = condition.period + (crossing ? 2 : 1);
    if (availableCandles(context) < required) return insufficient("RSI", required, availableCandles(context));
    // Crossing signals must use the same bounded window in live evaluation and
    // backtests. A cached RSI is seeded at the beginning of the complete
    // backtest series, whereas live evaluation only loads `required` candles.
    const crossingCandles = crossing ? trailingCandles(context, required) : null;
    const observed = crossingCandles
      ? windowIndicator(context, calculateRsi, crossingCandles, condition.period)
      : context.indicatorCache
        ? context.indicatorCache.rsi(condition.period, endIndex(context))
        : windowIndicator(context, calculateRsi, historicalCandles(context), condition.period);
    if (observed === null) return insufficient("RSI", required, availableCandles(context));
    const previousObserved = crossingCandles
      ? windowIndicator(context, calculateRsi, crossingCandles.slice(0, -1), condition.period)
      : null;
    if (crossing && previousObserved === null)
      return insufficient("RSI", required, availableCandles(context));
    const matched = condition.operator === "CROSS_ABOVE"
      ? previousObserved! <= condition.value && observed > condition.value
      : condition.operator === "CROSS_BELOW"
        ? previousObserved! >= condition.value && observed < condition.value
        : compare(observed, condition.value, condition.operator);
    return {
      type: "RSI", matched, reasonCode: `RSI_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: crossing
        ? `RSI(${condition.period}) moved from ${previousObserved} to ${observed} and ${matched ? "matched" : "did not match"} ${condition.operator} ${condition.value}`
        : `RSI(${condition.period}) ${observed} ${matched ? "matched" : "did not match"} ${condition.operator} ${condition.value}`,
      observedValues: { indicator: "RSI", period: condition.period, operator: condition.operator,
        expected: condition.value, observed, ...(crossing ? { previousObserved } : {}) }, children: [],
    };
  }

  if ("indicator" in condition && condition.indicator === "BREAKOUT_RETEST_ATR") {
    const matched = context.atrRetestReady === true;
    return { type: condition.indicator, matched, reasonCode: matched ? "ATR_RETEST_CONFIRMED" : "WAITING_FOR_ATR_RETEST",
      explanation: matched ? "Breakout retest confirmed" : "Waiting for an eligible breakout retest",
      observedValues: {}, children: [] };
  }
  if ("indicator" in condition &&
      (condition.indicator === "BREAKOUT_ATR_DISTANCE" || condition.indicator === "POSITION_RETURN_ATR")) {
    const lot = context.position;
    const setup = lot?.atrSetup;
    const reference = condition.indicator === "POSITION_RETURN_ATR" ? lot?.entryPrice : setup?.breakoutLevel;
    const observed = setup && reference
      ? new Big(context.executionPrice ?? latestCandle(context).close).minus(reference).div(setup.atr).toString() : null;
    const matched = observed !== null && compare(observed, condition.value, condition.operator);
    return { type: condition.indicator, matched, reasonCode: matched ? "ATR_EXIT_MATCHED" :
      observed === null ? "ATR_SETUP_UNAVAILABLE" : "ATR_EXIT_NOT_MATCHED",
      explanation: observed === null ? "A position with a locked ATR is required" : `ATR distance: ${observed}`,
      observedValues: { observed, reference: reference ?? null, atr: setup?.atr ?? null,
        operator: condition.operator, threshold: condition.value }, children: [] };
  }
  if ("indicator" in condition && condition.indicator === "POSITION_RETURN_PCT") {
    if (!context.position || context.exitFeeRate === undefined) return {
      type: "POSITION_RETURN_PCT", matched: false, reasonCode: "POSITION_CONTEXT_REQUIRED",
      explanation: "POSITION_RETURN_PCT requires an open position lot and exit fee rate",
      observedValues: { observed: null, operator: condition.operator, expected: condition.value }, children: [],
    };
    const close = new Big(context.executionPrice ?? latestCandle(context).close);
    const { quantity, entryCost, entryFees, grossExitValue, estimatedExitFee, netExitProceeds,
      value: netReturnPct } = calculateNetReturn(context.position, close.toString(), context.exitFeeRate);
    const matched = compare(netReturnPct.toString(), condition.value, condition.operator);
    return {
      type: "POSITION_RETURN_PCT", matched,
      reasonCode: `POSITION_RETURN_PCT_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `Position ${context.position.id} net return ${netReturnPct.toString()}% ${matched ? "matched" : "did not match"} ${condition.operator} ${condition.value}%`,
      observedValues: { indicator: "POSITION_RETURN_PCT", positionId: context.position.id,
        operator: condition.operator, expected: condition.value, observed: netReturnPct.toString(),
        close: close.toString(), quantity: quantity.toString(), entryCost: entryCost.toString(),
        entryFees: entryFees.toString(), grossExitValue: grossExitValue.toString(),
        estimatedExitFee: estimatedExitFee.toString(), netExitProceeds: netExitProceeds.toString(),
        exitFeeRate: context.exitFeeRate }, children: [],
    };
  }

  if ("indicator" in condition && condition.indicator === "TRAILING_RETURN_PCT") {
    const openedAt = context.position?.openedAt ? new Date(context.position.openedAt) : null;
    if (!context.position || context.exitFeeRate === undefined || !openedAt || !Number.isFinite(openedAt.getTime())) return {
      type: "TRAILING_RETURN_PCT", matched: false, reasonCode: "POSITION_CONTEXT_REQUIRED",
      explanation: "TRAILING_RETURN_PCT requires an open position lot, its opening time, and exit fee rate",
      observedValues: { observed: null, highestReturnPct: null, trailingThreshold: null }, children: [],
    };
    // A fill can arrive after an interval has opened. Its close is still the first
    // observable closed-candle return for the lot, so compare the close timestamp.
    const lotCandles = context.executionPrice === undefined
      ? historicalCandles(context).filter((candle) => candle.closeTime > openedAt) : [];
    const returns = context.executionPrice !== undefined
      ? [calculateNetReturn(context.position, context.position.pricePeak ?? context.executionPrice, context.exitFeeRate).value,
         calculateNetReturn(context.position, context.executionPrice, context.exitFeeRate).value]
      : lotCandles.map((candle) => calculateNetReturn(context.position!, candle.close, context.exitFeeRate!).value);
    if (!returns.length) return insufficient("TRAILING_RETURN_PCT", 1, 0);
    const currentReturnPct = returns.at(-1)!;
    const highestReturnPct = returns.reduce((highest, value) => value.gt(highest) ? value : highest);
    const activated = highestReturnPct.gte(condition.activationPct);
    const distanceThreshold = highestReturnPct.minus(condition.trailingDistancePct);
    const trailingThreshold = distanceThreshold.gt(condition.minimumExitPct)
      ? distanceThreshold : new Big(condition.minimumExitPct);
    const matched = activated && currentReturnPct.lte(trailingThreshold);
    return { type: "TRAILING_RETURN_PCT", matched,
      reasonCode: `TRAILING_RETURN_PCT_${matched ? "MATCHED" : activated ? "ABOVE_THRESHOLD" : "NOT_ACTIVATED"}`,
      explanation: `Lot ${context.position.id} trailing return ${activated ? "is active" : "is not active"}; current ${currentReturnPct}%`,
      observedValues: { indicator: "TRAILING_RETURN_PCT", positionId: context.position.id,
        activationPct: condition.activationPct, minimumExitPct: condition.minimumExitPct,
        trailingDistancePct: condition.trailingDistancePct, currentReturnPct: currentReturnPct.toString(),
        observed: currentReturnPct.toString(), highestReturnPct: highestReturnPct.toString(),
        trailingThreshold: trailingThreshold.toString(), activated, closedCandlesSinceEntry: lotCandles.length,
        exitFeeRate: context.exitFeeRate }, children: [] };
  }

  if ("indicator" in condition && condition.indicator === "EMA_CROSS_CONFIRMATION") {
    const required = condition.period + condition.confirmationCandles;
    if (availableCandles(context) < required)
      return insufficient("EMA_CROSS_CONFIRMATION", required, availableCandles(context));
    // Use the same bounded input in live evaluation and backtests. Live runs load
    // exactly `required` candles, while backtests pass the complete prefix.
    const calculationCandles = trailingCandles(context, required);
    const firstIndex = calculationCandles.length - condition.confirmationCandles - 1;
    const selected = calculationCandles.slice(firstIndex);
    const emas = selected.map((_, index) =>
      windowIndicator(context, calculateEma, calculationCandles.slice(0, firstIndex + index + 1), condition.period)!);
    const closes = selected.map((candle) => new Big(candle.close));
    const confirmedSides = closes.slice(1).map((close, index) => condition.direction === "ABOVE"
      ? close.gt(emas[index + 1]) : close.lt(emas[index + 1]));
    const previousOnOppositeSide = condition.direction === "ABOVE"
      ? closes[0].lte(emas[0]) : closes[0].gte(emas[0]);
    const matched = previousOnOppositeSide && confirmedSides.every(Boolean);
    return {
      type: "EMA_CROSS_CONFIRMATION", matched,
      reasonCode: `EMA_CROSS_CONFIRMATION_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `EMA(${condition.period}) ${condition.direction} crossing ${matched ? "was" : "was not"} confirmed by ${condition.confirmationCandles} candles`,
      observedValues: { indicator: "EMA_CROSS_CONFIRMATION", period: condition.period,
        direction: condition.direction, confirmationCandles: condition.confirmationCandles,
        closes: closes.map(String), emas: emas.map(String), previousOnOppositeSide,
        confirmedSides: confirmedSides.map(String) }, children: [],
    };
  }

  if ("indicator" in condition && condition.indicator === "MARKET_REGIME") {
    const periods = [7, 25, 100] as const;
    // Live evaluation loads exactly the required trailing history. Recompute
    // from that same bounded window in backtests so each EMA has an identical
    // SMA seed in both execution modes.
    const calculationCandles = trailingCandles(context, 100);
    const emas = periods.map((period) => windowIndicator(context, calculateEma, calculationCandles, period));
    if (emas.some((ema) => ema === null)) return insufficient("MARKET_REGIME", 100, availableCandles(context));
    const [ema7, ema25, ema100] = emas as [number, number, number];
    const observed = ema7 > ema25 && ema25 > ema100 ? "BULLISH"
      : ema7 < ema25 && ema25 < ema100 ? "BEARISH" : "SIDEWAYS";
    const matched = observed === condition.value;
    return { type: "MARKET_REGIME", matched,
      reasonCode: `MARKET_REGIME_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `Market regime was ${observed} and ${matched ? "matched" : "did not match"} ${condition.value}`,
      observedValues: { indicator: "MARKET_REGIME", expected: condition.value, observed, ema7, ema25, ema100 },
      children: [] };
  }

  if ("indicator" in condition && condition.indicator === "EMA_SLOPE") {
    const required = condition.period + condition.lookbackCandles;
    if (availableCandles(context) < required) return insufficient("EMA_SLOPE", required, availableCandles(context));
    // Bound both EMA calculations to the history live evaluation requests.
    // The earlier value is the SMA seed after `period` candles and the current
    // value is obtained after applying the following lookback candles.
    const calculationCandles = trailingCandles(context, required);
    const previousEma = windowIndicator(context, calculateEma, calculationCandles.slice(0, condition.period), condition.period);
    const currentEma = windowIndicator(context, calculateEma, calculationCandles, condition.period);
    if (currentEma === null || previousEma === null) return insufficient("EMA_SLOPE", required, availableCandles(context));
    const slopePct = new Big(previousEma).eq(0) ? null
      : new Big(currentEma).minus(previousEma).div(previousEma).times(100).toString();
    const matched = slopePct !== null && compare(slopePct, condition.value, condition.operator);
    return { type: "EMA_SLOPE", matched, reasonCode: `EMA_SLOPE_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `EMA(${condition.period}) changed ${slopePct ?? "undefined"}% over ${condition.lookbackCandles} candles and ${matched ? "matched" : "did not match"} ${condition.operator} ${condition.value}%`,
      observedValues: { indicator: "EMA_SLOPE", period: condition.period,
        lookbackCandles: condition.lookbackCandles, operator: condition.operator, expected: condition.value,
        observed: slopePct, previousEma, currentEma }, children: [] };
  }

  if ("indicator" in condition && condition.indicator === "EMA_DEVIATION_PCT") {
    const observedEma = context.indicatorCache
      ? context.indicatorCache.ema(condition.period, endIndex(context))
      : windowIndicator(context, calculateEma, historicalCandles(context), condition.period);
    if (observedEma === null) return insufficient("EMA_DEVIATION_PCT", condition.period, availableCandles(context));
    const close = new Big(latestCandle(context).close);
    const ema = new Big(observedEma);
    const deviationPct = ema.eq(0) ? null : close.minus(ema).div(ema).times(100);
    const matched = deviationPct !== null && compare(deviationPct.toString(), condition.value, condition.operator);
    const observed = deviationPct?.toString() ?? null;
    return {
      type: "EMA_DEVIATION_PCT", matched,
      reasonCode: `EMA_DEVIATION_PCT_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `Close deviation from EMA(${condition.period}) was ${observed ?? "undefined"}% and ${matched ? "matched" : "did not match"} ${condition.operator} ${condition.value}%`,
      observedValues: { indicator: "EMA_DEVIATION_PCT", period: condition.period,
        operator: condition.operator, expected: condition.value, observed, close: close.toString(), ema: observedEma },
      children: [],
    };
  }

  if ("indicator" in condition) {
    const observedEma = context.indicatorCache
      ? context.indicatorCache.ema(condition.period, endIndex(context))
      : windowIndicator(context, calculateEma, historicalCandles(context), condition.period);
    if (observedEma === null) return insufficient("EMA_DISTANCE", condition.period, availableCandles(context));
    const close = new Big(latestCandle(context).close);
    const ema = new Big(observedEma);
    const distancePct = ema.eq(0) ? null : Number(close.minus(ema).abs().div(ema).times(100));
    const sideMatched = condition.position === "ABOVE" ? close.gt(ema) : close.lt(ema);
    const distanceMatched = condition.maximumDistancePct === undefined ||
      (distancePct !== null && new Big(distancePct).lte(condition.maximumDistancePct));
    const matched = sideMatched && distanceMatched;
    const distanceExplanation = condition.maximumDistancePct === undefined
      ? "with any distance"
      : `within ${condition.maximumDistancePct}% (observed ${distancePct ?? "undefined"}%)`;
    return {
      type: "EMA_DISTANCE", matched,
      reasonCode: `EMA_DISTANCE_${matched ? "MATCHED" : "NOT_MATCHED"}`,
      explanation: `Close ${close.toString()} ${matched ? "matched" : "did not match"} ${condition.position} EMA(${condition.period}) ${observedEma} ${distanceExplanation}`,
      observedValues: { indicator: "EMA_DISTANCE", period: condition.period, position: condition.position,
        maximumDistancePct: condition.maximumDistancePct ?? null, close: close.toString(), ema: observedEma,
        sideMatched, distanceMatched, distancePct }, children: [],
    };
  }

  const rule = condition.candleSequence;
  if (availableCandles(context) < rule.count)
    return insufficient("CANDLE_SEQUENCE", rule.count, availableCandles(context));
  const selected = trailingCandles(context, rule.count);
  const matched = matchesCandleSequence(selected, rule);
  return {
    type: "CANDLE_SEQUENCE", matched,
    reasonCode: `CANDLE_SEQUENCE_${matched ? "MATCHED" : "NOT_MATCHED"}`,
    explanation: `Last ${rule.count} candles ${matched ? "matched" : "did not match"} ${rule.direction} with minimum ${rule.minimumBodyChangePct}% body change`,
    observedValues: {
      count: rule.count,
      expectedDirection: rule.direction,
      minimumBodyChangePct: rule.minimumBodyChangePct,
      directions: selected.map(classifyCandleDirection),
      bodyChangePct: selected.map((candle) => String(calculateCandleBodyChangePct(candle))),
    },
    children: [],
  };
}

/** Evaluates one validated condition tree without persistence, time, or position dependencies. */
export function evaluateCondition(
  condition: StrategyCondition,
  context: ConditionEvaluationContext,
): ConditionEvaluation {
  if (historicalCandles(context).some((candle) => !candle.isClosed))
    throw new Error("condition evaluation requires closed candles");
  return evaluateNode(condition, context);
}

/** Internal fast path for a history that the backtest runner already validated. */
export function evaluateValidatedCondition(
  condition: StrategyCondition,
  context: ConditionEvaluationContext,
): ConditionEvaluation {
  return evaluateNode(condition, context);
}
