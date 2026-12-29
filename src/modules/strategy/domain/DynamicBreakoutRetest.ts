import Big from "big.js";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { MARKET_INTERVAL_MILLISECONDS } from "@/src/shared/domain/MarketInterval";
import { breakoutRetestExit, localTime, type BreakoutRetestConfig } from "./BreakoutRetest";

export type DynamicBreakoutConfig = {
  lookbackCandles: number; atrPeriod: number; expiryCandles: number;
  entryAtr: string; stopAtr: string; targetAtr: string;
  entryCutoff?: string; exitCutoff?: string; timeZone?: string;
};

export const defaultDynamicBreakout: DynamicBreakoutConfig = {
  lookbackCandles: 96, atrPeriod: 14, expiryCandles: 6,
  entryAtr: "0.25", stopAtr: "1", targetAtr: "2",
  entryCutoff: "18:00", exitCutoff: "20:00", timeZone: "Europe/Budapest",
};

export function isDynamicBreakoutConfig(value: unknown): value is DynamicBreakoutConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as DynamicBreakoutConfig;
  if (Object.keys(c).some(key => !Object.hasOwn(defaultDynamicBreakout, key))) return false;
  if (![[c.lookbackCandles, 500], [c.atrPeriod, 500], [c.expiryCandles, 100]]
    .every(([n, limit]) => Number.isInteger(n) && n >= 1 && n <= limit)) return false;
  if (![c.entryAtr, c.stopAtr, c.targetAtr].every(n => typeof n === "string" &&
    /^\d{1,2}(?:\.\d{1,8})?$/.test(n) && new Big(n).gt(0))) return false;
  if (!new Big(c.entryAtr).lt(c.targetAtr)) return false;
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const validTime = (value: unknown) => value === undefined || value === "" ||
    (typeof value === "string" && time.test(value));
  if (!validTime(c.entryCutoff) || !validTime(c.exitCutoff) ||
      (c.entryCutoff && c.exitCutoff && c.entryCutoff >= c.exitCutoff) ||
      (c.timeZone !== undefined && typeof c.timeZone !== "string")) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: c.timeZone || "UTC" }); } catch { return false; }
  return true;
}

export type DynamicSetup = Pick<BreakoutRetestConfig, "entryLow" | "entryHigh" | "stopLoss" | "takeProfit"> & {
  breakoutLevel?: string; breakoutAt: number; retestAt: number | null; expiresAt: number; atr: string;
};
export const dynamicWarmup = (c: Pick<DynamicBreakoutConfig, "lookbackCandles" | "atrPeriod">) => Math.max(c.lookbackCandles, c.atrPeriod);

/** Simple rolling ATR: N true ranges incl. the evaluated candle, each with a previous close. */
function atr(history: readonly Candle[], index: number, period: number): Big {
  let total = new Big(0);
  for (let i = index - period + 1; i <= index; i++) {
    const { high, low } = history[i];
    const previous = history[i - 1].close;
    const h = new Big(high);
    const l = new Big(low);
    const tr = [h.minus(l), h.minus(previous).abs(), l.minus(previous).abs()];
    total = total.plus(tr.reduce((a, b) => a.gt(b) ? a : b));
  }
  return total.div(period);
}

/** One closed candle, using its strictly historical prefix. Never reads index + 1. */
type SetupParameters = Pick<DynamicBreakoutConfig, "lookbackCandles" | "atrPeriod" | "expiryCandles" | "entryAtr"> &
  Partial<Pick<DynamicBreakoutConfig, "stopAtr" | "targetAtr">> & { entryMinAtr?: number };

export function advanceDynamicSetup(config: SetupParameters, setup: DynamicSetup | null,
  history: readonly Candle[], index: number): DynamicSetup | null {
  const candle = history[index];
  if (!candle?.isClosed) return setup;
  const time = candle.closeTime.getTime() + 1;
  const step = MARKET_INTERVAL_MILLISECONDS[candle.interval];
  const depth = dynamicWarmup(config);
  if (index < depth) return null;
  for (let i = index - depth + 1; i <= index; i++)
    if (history[i].openTime.getTime() - history[i - 1].openTime.getTime() !== step ||
        !history[i - 1].isClosed) return null;

  const close = new Big(candle.close);
  const high = new Big(candle.high);
  const reference = setup?.breakoutLevel ?? setup?.entryLow;
  if (setup && reference && time < setup.expiresAt && !close.lt(reference) && (config.targetAtr === undefined || !high.gte(setup.takeProfit))) {
    if (setup.retestAt === null && time > setup.breakoutAt && new Big(candle.open).gte(reference) &&
        new Big(candle.low).lte(reference) && close.gt(reference))
      return { ...setup, retestAt: time };
    return setup;
  }
  let level = new Big(history[index - config.lookbackCandles].high);
  for (let i = index - config.lookbackCandles + 1; i < index; i++)
    if (level.lt(history[i].high)) level = new Big(history[i].high);
  if (!close.gt(level)) return null;
  const range = atr(history, index, config.atrPeriod);
  if (!range.gt(0)) return null;
  const stop = level.minus(range.times(config.stopAtr ?? 0));
  const target = level.plus(range.times(config.targetAtr ?? 0));
  if (!stop.gt(0) || (config.targetAtr !== undefined && high.gte(target))) return null;
  // Allow the Nth subsequent candle and its following open, then expire.
  return { ...(config.entryMinAtr === undefined ? {} : { breakoutLevel: level.toString() }), entryLow: level.plus(range.times(config.entryMinAtr ?? 0)).toString(), entryHigh: level.plus(range.times(config.entryAtr)).toString(),
    stopLoss: stop.toString(), takeProfit: target.toString(), atr: range.toString(),
    breakoutAt: time, retestAt: null, expiresAt: time + (config.expiryCandles + 1) * step };
}

export function dynamicEntryReason(config: DynamicBreakoutConfig, setup: DynamicSetup | null,
  now: Date, price?: string): string {
  if (config.entryCutoff && localTime(now, config.timeZone || "UTC").time >= config.entryCutoff) return "ENTRY_CUTOFF";
  if (!setup || now.getTime() >= setup.expiresAt) return "WAITING_FOR_BREAKOUT";
  if (setup.retestAt === null || now.getTime() < setup.retestAt) return "WAITING_FOR_RETEST";
  if (price !== undefined && (new Big(price).lt(setup.entryLow) || new Big(price).gt(setup.entryHigh)))
    return "OUTSIDE_ENTRY_BAND";
  return "BREAKOUT_RETEST_CONFIRMED";
}

export function dynamicExit(config: DynamicBreakoutConfig, levels: DynamicSetup, price: string,
  now: Date, openedAt: Date) {
  return breakoutRetestExit({ ...config, ...levels }, price, now, openedAt);
}
