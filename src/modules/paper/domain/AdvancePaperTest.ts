import Big from "big.js";
import {
  calculateBacktestMarketPrice, closeSelectedBacktestPositions, fillBacktestEntry, reserveBacktestEntry,
  type BacktestExecutionConfig, type BacktestOpenPosition, type BacktestPortfolio,
} from "@/src/modules/bot/domain/BacktestPortfolio";
import { applyEntryTriggerPolicy } from "@/src/modules/bot/domain/EntryTriggerPolicy";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { requiredCandles } from "@/src/modules/strategy/application/EvaluateStrategyForClosedCandleUseCase";
import { breakoutRetestExit, evaluateBreakoutRetest } from "@/src/modules/strategy/domain/BreakoutRetest";
import { evaluateStrategy } from "@/src/modules/strategy/domain/StrategyEngine";
import type { StrategyDefinitionV1 } from "@/src/modules/strategy/domain/StrategyDefinition";
import { MARKET_INTERVAL_MILLISECONDS, type MarketInterval } from "@/src/shared/domain/MarketInterval";

export type PaperQuote = { bid: string; ask: string; observedAt: Date };
export type PaperWorkerState = {
  lastObservedAt?: number; previousEntryMatched?: boolean; lastEntryFillIndex?: number;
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
};

const hasTrailingExit = (condition: StrategyDefinitionV1["exit"]): boolean => {
  if ("all" in condition) return condition.all.some(hasTrailingExit);
  if ("any" in condition) return condition.any.some(hasTrailingExit);
  return "indicator" in condition && condition.indicator === "TRAILING_RETURN_PCT";
};

export function advancePaperTest(input: PaperAdvanceInput) {
  const { quote, definition, settings, candles } = input;
  const observed = quote.observedAt.getTime();
  let portfolio = input.portfolio;
  let state = { ...input.state };
  let lastCandleOpenTime = input.lastCandleOpenTime;
  const opened: BacktestOpenPosition[] = [];
  const exits: { id: string; reason: string }[] = [];
  if (state.lastObservedAt !== undefined && state.lastObservedAt >= observed)
    return { processed: false as const };

  state.lastObservedAt = observed;
  const candle = candles.at(-1);
  const intervalMs = MARKET_INTERVAL_MILLISECONDS[input.timeframe];
  const expectedOpen = Math.floor(observed / intervalMs) * intervalMs - intervalMs;
  const latest = candle?.openTime.getTime();
  const freshCandle = candle && latest === expectedOpen &&
    candles.every((c, i) => i === 0 || c.openTime.getTime() === candles[i - 1].openTime.getTime() + intervalMs);
  const newCandle = freshCandle && latest > (lastCandleOpenTime?.getTime() ?? -Infinity);
  const activation = input.activatedAt?.getTime() ?? Infinity;
  const canBuy = input.status === "ACTIVE" && portfolio.openPositions.length < input.maxOpenPositions;
  let enter = false;
  let breakoutSignal: number | undefined;
  let decision = freshCandle ? "HOLD" : "WAITING_FOR_CLOSED_CANDLES";
  let exitIds: string[] = [];
  let exitReason = "STRATEGY_EXIT";

  if (definition.breakoutRetest) {
    const config = definition.breakoutRetest;
    if (new Big(quote.ask).gte(config.takeProfit)) state.lastObservedTarget = observed;
    const reasons = new Map(portfolio.openPositions.map(p => [p.id,
      breakoutRetestExit(config, quote.bid, quote.observedAt, new Date(p.openedAt))]));
    exitIds = Array.from(reasons).filter(([, reason]) => reason !== null).map(([id]) => id);
    if (exitIds.length) decision = exitReason = reasons.get(exitIds[0]) ?? "STRATEGY_EXIT";
    if (freshCandle) {
      // A repeated quote may make the same confirmed setup executable, but a
      // fulfilled setup cannot buy again, including after process restart.
      const effectiveAsk = calculateBacktestMarketPrice("BUY", quote.ask, settings.slippageRate);
      const signal = evaluateBreakoutRetest(config, candles.filter(c =>
        c.closeTime.getTime() + 1 >= activation), effectiveAsk, quote.observedAt);
      breakoutSignal = signal.retestCloseTime?.getTime();
      enter = signal.canEnter && breakoutSignal !== undefined && breakoutSignal !== state.lastBreakoutEntry &&
        (state.lastObservedTarget ?? -Infinity) < (breakoutSignal ?? -Infinity) &&
        new Big(quote.ask).gte(config.entryLow);
      if (!exitIds.length) decision = signal.reason;
    }
  } else if (newCandle) {
    const lookback = Math.max(requiredCandles(definition.entry), requiredCandles(definition.exit));
    const trailing = hasTrailingExit(definition.exit);
    const oldest = portfolio.openPositions.reduce((n, p) => Math.min(n, Date.parse(p.openedAt)), Infinity);
    const lotLookback = trailing && Number.isFinite(oldest)
      ? Math.max(1, Math.ceil((latest - oldest) / intervalMs) + 1)
      : 1;
    const need = Math.max(lookback, lotLookback);
    if (candles.length >= need) {
      const evaluation = evaluateStrategy({
        definition, candles: candles.slice(-need), evaluatedCandle: candle,
        position: {
          hasOpenPositions: portfolio.openPositions.length > 0,
          openPositionCount: portfolio.openPositions.length, exitFeeRate: settings.feeRate,
          positions: portfolio.openPositions.map(p => ({
            id: p.id, entryPrice: p.entryPrice, quantity: p.quantity,
            entryCost: p.entryNotional, entryFees: p.entryFee, openedAt: p.openedAt,
          })),
        },
      });
      const trigger = applyEntryTriggerPolicy(definition.entryPolicy, {
        previousEntryMatched: state.previousEntryMatched ?? false,
        lastEntryFillIndex: state.lastEntryFillIndex ?? null,
      }, evaluation.entry.matched, latest / intervalMs);
      state.previousEntryMatched = trigger.state.previousEntryMatched;
      decision = evaluation.reasonCode;
      if (evaluation.action === "SELL") exitIds = evaluation.selectedPositionIds;
      enter = evaluation.action === "BUY" && trigger.allowed && candle.closeTime.getTime() + 1 >= activation;
      if (evaluation.action === "BUY" && !trigger.allowed) decision = trigger.reason;
    } else {
      decision = "INSUFFICIENT_CANDLE_HISTORY";
    }
  }

  if (newCandle) lastCandleOpenTime = candle.openTime;
  if (exitIds.length) {
    const closed = closeSelectedBacktestPositions(portfolio, settings, {
      positionIds: exitIds, nextOpen: quote.bid, filledAt: quote.observedAt,
    });
    portfolio = closed.portfolio;
    exits.push(...closed.positions.map(p => ({ id: p.id, reason: exitReason })));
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
  state.lastDecision = decision;
  return { processed: true as const, portfolio, opened, exits, state, lastCandleOpenTime,
    status: input.status === "EXIT_ONLY" && !portfolio.openPositions.length ? "INACTIVE" as const : input.status };
}
