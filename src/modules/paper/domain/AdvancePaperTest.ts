import { advanceAtrRetest, atrEntryReady, atrInvalidatedAtPrice, breakoutRetestRule } from "@/src/modules/strategy/domain/AtrRetestRules";
import Big from "big.js";
import {
  closeSelectedBacktestPositions, fillBacktestEntry, reserveBacktestEntry,
  type BacktestFill, type BacktestExecutionConfig, type BacktestOpenPosition, type BacktestPortfolio,
} from "@/src/modules/bot/domain/BacktestPortfolio";
import { applyEntryTriggerPolicy } from "@/src/modules/bot/domain/EntryTriggerPolicy";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { requiredCandles } from "@/src/modules/strategy/application/EvaluateStrategyForClosedCandleUseCase";
import { breakoutRetestExit, evaluateBreakoutRetest } from "@/src/modules/strategy/domain/BreakoutRetest";
import { advanceDynamicSetup, dynamicEntryReason, dynamicExit, type DynamicSetup } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import { evaluateStrategy, type StrategyEvaluation, type StrategyEngineInput } from "@/src/modules/strategy/domain/StrategyEngine";
import type { StrategyDefinitionV1 } from "@/src/modules/strategy/domain/StrategyDefinition";
import { MARKET_INTERVAL_MILLISECONDS, type MarketInterval } from "@/src/shared/domain/MarketInterval";

export type PaperQuote = { bid: string; ask: string; observedAt: Date };
export type PaperWorkerState = {
  pendingStrategyVersionId?: string; pendingStrategyVersionNumber?: number;
  lastObservedAt?: number;
  lastMinuteOpenTime?: number;
  legacyPricePositionIds?: string[];
  minutePricePeaks?: Record<string, string>; previousEntryMatched?: boolean; lastEntryFillIndex?: number;
  dynamicSetup?: DynamicSetup | null; dynamicPositionLevels?: Record<string, DynamicSetup>;
  lastBreakoutEntry?: number; lastObservedTarget?: number; lastDecision?: string;
};
export type PaperAdvanceInput = {
  status: "ACTIVE" | "EXIT_ONLY";
  settings: BacktestExecutionConfig;
  definition: StrategyDefinitionV1;
  timeframe: MarketInterval;
  activatedAt: Date | null;
  lastCandleOpenTime: Date | null;
  maxOpenPositions: number;
  portfolio: BacktestPortfolio;
  state: PaperWorkerState;
  candles: readonly Candle[];
  quote: PaperQuote;
  positionId: () => string;
  backtestWindow?: {
    continuous: boolean;
    lookback: number;
    evaluate?: typeof evaluateStrategy;
    evaluationCandles: readonly Candle[];
    windowIndicatorCache?: StrategyEngineInput["windowIndicatorCache"];
  };
  candleEvaluations?: StrategyEngineInput["candleEvaluations"];
  minuteExecution?: { openTime: Date; legacyQuote?: PaperQuote };
};

const hasTrailingExit = (condition: StrategyDefinitionV1["exit"]): boolean => {
  if ("all" in condition) return condition.all.some(hasTrailingExit);
  if ("any" in condition) return condition.any.some(hasTrailingExit);
  return "indicator" in condition && condition.indicator === "TRAILING_RETURN_PCT";
};

const usesMinuteExitPrice = (condition: StrategyDefinitionV1["exit"]): boolean => {
  if ("all" in condition) return condition.all.some(usesMinuteExitPrice);
  if ("any" in condition) return condition.any.some(usesMinuteExitPrice);
  return "indicator" in condition && ["POSITION_RETURN_PCT", "TRAILING_RETURN_PCT",
    "BREAKOUT_ATR_DISTANCE", "POSITION_RETURN_ATR"].includes(condition.indicator);
};

export function advancePaperTest(input: PaperAdvanceInput) {
  const { quote, definition, settings, candles } = input;
  const { minuteExecution } = input;
  const observed = quote.observedAt.getTime();
  let portfolio = input.portfolio;
  let state = { ...input.state };
  let lastCandleOpenTime = input.lastCandleOpenTime;
  const opened: BacktestOpenPosition[] = [];
  const fills: BacktestFill[] = [];
  let evaluated: StrategyEvaluation | undefined;
  const exits: { id: string; reason: string }[] = [];
  if (state.lastObservedAt !== undefined && state.lastObservedAt >= observed)
    return { processed: false as const };

  state.lastObservedAt = observed;
  if (minuteExecution) state.lastMinuteOpenTime = +minuteExecution.openTime;
  const legacyIds = new Set(state.legacyPricePositionIds);
  const legacyOnly = Boolean(minuteExecution && !minuteExecution.legacyQuote);
  const minuteExit = Boolean(minuteExecution && usesMinuteExitPrice(definition.exit));
  if (minuteExecution && hasTrailingExit(definition.exit)) {
    const peaks = { ...state.minutePricePeaks };
    for (const p of portfolio.openPositions) {
      if (!legacyIds.has(p.id) && (!peaks[p.id] || new Big(quote.bid).gt(peaks[p.id]))) peaks[p.id] = quote.bid;
    }
    state.minutePricePeaks = peaks;
  }
  const exitQuote = (id: string) => legacyIds.has(id) && minuteExecution?.legacyQuote
    ? minuteExecution.legacyQuote : quote;
  const candle = candles.at(-1);
  const intervalMs = MARKET_INTERVAL_MILLISECONDS[input.timeframe];
  const expectedOpen = Math.floor(observed / intervalMs) * intervalMs - intervalMs;
  const latest = candle?.openTime.getTime();
  const freshCandle = candle && latest === expectedOpen &&
    (input.backtestWindow?.continuous ?? candles.every((c, i) =>
      i === 0 || c.openTime.getTime() === candles[i - 1].openTime.getTime() + intervalMs));
  const newCandle = freshCandle && latest > (lastCandleOpenTime?.getTime() ?? -Infinity);
  const activation = input.activatedAt?.getTime() ?? Infinity;
  const canBuy = input.status === "ACTIVE" && portfolio.openPositions.length < input.maxOpenPositions;
  let enter = false;
  let breakoutSignal: number | undefined;
  let openingLevels: DynamicSetup | null = null;
  const perPositionReason = new Map<string, string>();
  let decision = freshCandle ? "HOLD" : "WAITING_FOR_CLOSED_CANDLES";
  let exitIds: string[] = [];
  let exitReason = "STRATEGY_EXIT";

  const atrRule = breakoutRetestRule(definition.entry)[0];
  if (definition.dynamicBreakout) {
    const config = definition.dynamicBreakout;
    const levels = { ...state.dynamicPositionLevels };
    state.dynamicPositionLevels = levels;
    for (const p of portfolio.openPositions) {
      const locked = levels[p.id];
      if (legacyOnly && legacyIds.has(p.id)) continue;
      const price = exitQuote(p.id);
      const reason = locked && dynamicExit(config, locked, price.bid, price.observedAt, new Date(p.openedAt));
      if (reason) { exitIds.push(p.id); perPositionReason.set(p.id, reason); }
    }

    let setup = state.dynamicSetup ?? null;
    if (setup && setup.breakoutAt < activation) setup = null;
    if (newCandle) {
      const last = input.lastCandleOpenTime?.getTime();
      if (last !== undefined && candles[0].openTime.getTime() > last + intervalMs) setup = null;
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        if (c.openTime.getTime() > (last ?? -Infinity) && c.closeTime.getTime() + 1 >= activation)
          setup = advanceDynamicSetup(config, setup, candles, i);
      }
    }
    if (setup && (observed >= setup.expiresAt || new Big(quote.ask).gte(setup.takeProfit))) setup = null;
    state.dynamicSetup = setup;
    if (freshCandle) {
      decision = dynamicEntryReason(config, setup, quote.observedAt, quote.ask);
      if (decision === "BREAKOUT_RETEST_CONFIRMED" && setup) {
        breakoutSignal = setup.breakoutAt;
        enter = breakoutSignal !== state.lastBreakoutEntry;
        if (enter) openingLevels = setup;
        else decision = "SETUP_ALREADY_TRADED";
      }
    }
    if (exitIds.length) decision = perPositionReason.get(exitIds[0]) ?? "STRATEGY_EXIT";
  } else if (definition.breakoutRetest) {
    const config = definition.breakoutRetest;
    if (new Big(quote.ask).gte(config.takeProfit)) state.lastObservedTarget = observed;
    const reasons = new Map(portfolio.openPositions.filter(p => !legacyOnly || !legacyIds.has(p.id)).map(p => {
      const price = exitQuote(p.id);
      return [p.id, breakoutRetestExit(config, price.bid, price.observedAt, new Date(p.openedAt))];
    }));
    exitIds = Array.from(reasons).filter(([, reason]) => reason !== null).map(([id]) => id);
    if (exitIds.length) decision = exitReason = reasons.get(exitIds[0]) ?? "STRATEGY_EXIT";
    if (freshCandle) {
      // A repeated quote may make the same confirmed setup executable, but a
      // fulfilled setup cannot buy again, including after process restart.
      const signal = evaluateBreakoutRetest(config, candles.filter(c =>
        c.closeTime.getTime() + 1 >= activation), quote.ask, quote.observedAt);
      breakoutSignal = signal.retestCloseTime?.getTime();
      enter = signal.canEnter && breakoutSignal !== undefined && breakoutSignal !== state.lastBreakoutEntry &&
        (state.lastObservedTarget ?? -Infinity) < (breakoutSignal ?? -Infinity);
      if (!exitIds.length) decision = signal.reason;
    }
  } else if (newCandle || ((atrRule || (minuteExit && portfolio.openPositions.length)) && freshCandle)) {
    let atrReady = false;
    if (atrRule) {
      let setup = state.dynamicSetup ?? null;
      const last = input.lastCandleOpenTime?.getTime();
      if (setup && (setup.breakoutAt < activation ||
        (last !== undefined && candles[0].openTime.getTime() > last + intervalMs))) setup = null;
      for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        if (newCandle && c.openTime.getTime() > (last ?? -Infinity) && c.closeTime.getTime() + 1 >= activation)
          setup = advanceAtrRetest(atrRule, setup, candles, i);
      }
      if (atrInvalidatedAtPrice(atrRule, setup, quote.ask)) setup = null;
      state.dynamicSetup = setup;
      atrReady = Boolean(setup && (definition.entryPolicy?.trigger === "ONCE_PER_SETUP" ||
        setup.breakoutAt !== state.lastBreakoutEntry) &&
        atrEntryReady(setup, observed, quote.ask));
      state.dynamicPositionLevels = { ...state.dynamicPositionLevels };
    }
    const lookback = input.backtestWindow?.lookback ?? Math.max(requiredCandles(definition.entry), requiredCandles(definition.exit));
    const trailing = hasTrailingExit(definition.exit);
    const oldest = portfolio.openPositions.reduce((n, p) =>
      !minuteExecution || legacyIds.has(p.id) ? Math.min(n, Date.parse(p.openedAt)) : n, Infinity);
    const lotLookback = trailing && Number.isFinite(oldest)
      ? Math.max(1, Math.ceil((latest - oldest) / intervalMs) + 1)
      : 1;
    const need = Math.max(lookback, lotLookback);
    if (candles.length >= need) {
      const evaluate = (positions: BacktestOpenPosition[], executionPrice?: string) => (input.backtestWindow?.evaluate ?? evaluateStrategy)({
        definition, candleEvaluations: input.candleEvaluations, windowIndicatorCache: input.backtestWindow?.windowIndicatorCache,
        candles: input.backtestWindow && need === lookback ? input.backtestWindow.evaluationCandles : candles.slice(-need), evaluatedCandle: candle, atrRetestReady: atrReady, executionPrice,
        position: {
          hasOpenPositions: positions.length > 0,
          openPositionCount: positions.length, exitFeeRate: settings.feeRate,
          positions: positions.map(p => ({
            id: p.id, entryPrice: p.entryPrice, quantity: p.quantity,
            entryCost: p.entryNotional, entryFees: p.entryFee, openedAt: p.openedAt,
            atrSetup: atrRule ? state.dynamicPositionLevels?.[p.id] : undefined,
            pricePeak: state.minutePricePeaks?.[p.id],
          })),
        },
      });
      const evaluation = evaluate(minuteExecution ? portfolio.openPositions.filter(p => !legacyIds.has(p.id)) :
        portfolio.openPositions, minuteExecution ? quote.bid : undefined);
      evaluated = evaluation;
      if (newCandle || minuteExit) exitIds = evaluation.selectedPositionIds;
      if (newCandle && minuteExecution && legacyIds.size && !legacyOnly) {
        const previous = evaluate(portfolio.openPositions.filter(p => legacyIds.has(p.id)));
        exitIds.push(...previous.selectedPositionIds);
      }
      const canEvaluateEntry = newCandle || Boolean(atrRule);
      const trigger = applyEntryTriggerPolicy(definition.entryPolicy, {
        previousEntryMatched: state.previousEntryMatched ?? false,
        lastEntryFillIndex: state.lastEntryFillIndex ?? null,
      }, evaluation.entry.matched, latest / intervalMs, atrRule && state.dynamicSetup
        ? { id: state.dynamicSetup.breakoutAt, lastFilledId: state.lastBreakoutEntry } : undefined);
      if (canEvaluateEntry) state.previousEntryMatched = trigger.state.previousEntryMatched;
      decision = evaluation.reasonCode;
      enter = canEvaluateEntry && evaluation.action === "BUY" && trigger.allowed && candle.closeTime.getTime() + 1 >= activation;
      if (enter && atrRule && state.dynamicSetup) {
        openingLevels = state.dynamicSetup;
        breakoutSignal = openingLevels.breakoutAt;
      }
      if (evaluation.action === "BUY" && !trigger.allowed) decision = trigger.reason;
    } else {
      decision = "INSUFFICIENT_CANDLE_HISTORY";
    }
  }

  if (newCandle) lastCandleOpenTime = candle.openTime;
  if (exitIds.length) {
    const groups = minuteExecution?.legacyQuote
      ? [exitIds.filter(id => !legacyIds.has(id)), exitIds.filter(id => legacyIds.has(id))] : [exitIds];
    for (const ids of groups.filter(group => group.length)) {
      const closed = closeSelectedBacktestPositions(portfolio, settings, {
        positionIds: ids, nextOpen: exitQuote(ids[0]).bid, filledAt: quote.observedAt,
      });
      portfolio = closed.portfolio;
      fills.push(...closed.fills);
      for (const p of closed.positions) {
        exits.push({ id: p.id, reason: perPositionReason.get(p.id) ?? exitReason });
        if (state.dynamicPositionLevels) delete state.dynamicPositionLevels[p.id];
        if (state.minutePricePeaks) delete state.minutePricePeaks[p.id];
        legacyIds.delete(p.id);
      }
    }
  } else if (enter && canBuy) {
    const reserve = reserveBacktestEntry(portfolio, settings, "paper-entry");
    if (reserve.ok) {
      const id = input.positionId();
      const fill = fillBacktestEntry(reserve.portfolio, settings, {
        reservationId: reserve.reservation.id, positionId: id, nextOpen: quote.ask, filledAt: quote.observedAt,
      });
      // Match the database's fixed scale and keep the original charged
      // notional separate from the truncated quantity.
      const quantity = new Big(fill.position.quantity).round(18, Big.roundDown);
      if (quantity.gt(0)) {
        const position = { ...fill.position, quantity: quantity.toString() };
        portfolio = { ...fill.portfolio,
          openPositions: [...portfolio.openPositions, position] };
        opened.push(position);
        fills.push({ ...fill.fill, quantity: position.quantity });
        if (openingLevels && state.dynamicPositionLevels) state.dynamicPositionLevels[id] = openingLevels;
        if (breakoutSignal !== undefined) state.lastBreakoutEntry = breakoutSignal;
        if (latest !== undefined) state.lastEntryFillIndex = latest / intervalMs;
        decision = "BUY";
      } else {
        decision = "QUANTITY_BELOW_PAPER_PRECISION";
      }
    } else {
      decision = reserve.reason;
    }
  } else if (enter) {
    decision = input.status === "EXIT_ONLY" ? "ENTRIES_DISABLED" : "POSITION_LIMIT";
  }
  if (minuteExecution) state.legacyPricePositionIds = Array.from(legacyIds);
  state.lastDecision = decision;
  return { processed: true as const, portfolio, opened, exits, fills, evaluated, state, lastCandleOpenTime,
    status: input.status === "EXIT_ONLY" && !portfolio.openPositions.length ? "INACTIVE" as const : input.status };
}
