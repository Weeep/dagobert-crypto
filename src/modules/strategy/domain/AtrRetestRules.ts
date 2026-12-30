import Big from "big.js";
import type { Candle } from "@/src/modules/market";
import { advanceDynamicSetup, type DynamicSetup } from "./DynamicBreakoutRetest";
import type { AtrRetestCondition, StrategyCondition } from "./StrategyDefinition";

export function breakoutRetestRule(condition: StrategyCondition): AtrRetestCondition[] {
  if ("all" in condition) return condition.all.flatMap(breakoutRetestRule);
  if ("any" in condition) return condition.any.flatMap(breakoutRetestRule);
  return "indicator" in condition && condition.indicator === "BREAKOUT_RETEST_ATR" ? [condition] : [];
}

export function guaranteesAtrSetup(condition: StrategyCondition): boolean {
  if ("all" in condition) return condition.all.some(guaranteesAtrSetup);
  if ("any" in condition) return condition.any.every(guaranteesAtrSetup);
  return "indicator" in condition && condition.indicator === "BREAKOUT_RETEST_ATR";
}

export function hasAtrExit(condition: StrategyCondition): boolean {
  if ("all" in condition) return condition.all.some(hasAtrExit);
  if ("any" in condition) return condition.any.some(hasAtrExit);
  return "indicator" in condition &&
    (condition.indicator === "BREAKOUT_ATR_DISTANCE" || condition.indicator === "POSITION_RETURN_ATR");
}

export function advanceAtrRetest(rule: AtrRetestCondition, setup: DynamicSetup | null,
  candles: readonly Candle[], index: number) {
  return advanceDynamicSetup({
    lookbackCandles: rule.breakoutLookbackCandles, atrPeriod: rule.atrPeriod,
    expiryCandles: rule.retestWindowCandles, entryAtr: String(rule.entryMaxAtrOffset),
    entryMinAtr: rule.entryMinAtrOffset,
    targetAtr: rule.invalidateAtAtrOffset?.toString(),
  }, setup, candles, index);
}

export function atrEntryReady(setup: DynamicSetup | null | undefined, at: number, price?: string) {
  return Boolean(setup && setup.retestAt !== null && at >= setup.retestAt && at < setup.expiresAt &&
    (price === undefined || (new Big(price).gte(setup.entryLow) && new Big(price).lte(setup.entryHigh))));
}

export function atrInvalidatedAtPrice(rule: AtrRetestCondition, setup: DynamicSetup | null | undefined, price: string) {
  return rule.invalidateAtAtrOffset !== undefined && !!setup && new Big(price).gte(setup.takeProfit);
}
