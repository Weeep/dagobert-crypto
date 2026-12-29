import Big from "big.js";

export type BreakoutRetestConfig = {
  entryLow: string; entryHigh: string; stopLoss: string; takeProfit: string;
  entryCutoff: string; exitCutoff: string; timeZone: string;
};
export type BreakoutCandle = {
  open: string; high: string; low: string; close: string; closeTime: Date;
  isClosed?: boolean;
};
export const defaultBreakoutRetest: BreakoutRetestConfig = {
  entryLow: "", entryHigh: "", stopLoss: "", takeProfit: "",
  entryCutoff: "18:00", exitCutoff: "20:00", timeZone: "Europe/Budapest",
};
const pricePattern = /^\d{1,20}(?:\.\d{1,18})?$/;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export function isBreakoutRetestConfig(value: unknown): value is BreakoutRetestConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as BreakoutRetestConfig;
  if (Object.keys(value).length !== Object.keys(defaultBreakoutRetest).length) return false;
  if (![config.stopLoss, config.entryLow, config.entryHigh, config.takeProfit].every(
    (v) => typeof v === "string" && pricePattern.test(v) && new Big(v).gt(0))) return false;
  if (!(new Big(config.stopLoss).lt(config.entryLow) && new Big(config.entryLow).lte(config.entryHigh)
    && new Big(config.entryHigh).lt(config.takeProfit))) return false;
  if (typeof config.entryCutoff !== "string" || typeof config.exitCutoff !== "string" ||
      !timePattern.test(config.entryCutoff) || !timePattern.test(config.exitCutoff) ||
      config.entryCutoff >= config.exitCutoff || typeof config.timeZone !== "string" || !config.timeZone) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: config.timeZone }); } catch { return false; }
  return true;
}

export function localTime(at: Date, timeZone: string) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Quotes control execution; only historical, closed, same-session candles can signal. */
export function evaluateBreakoutRetest(config: BreakoutRetestConfig, candles: readonly BreakoutCandle[],
  quote: string, now: Date): { canEnter: boolean; reason: string; retestCloseTime: Date | null } {
  const session = localTime(now, config.timeZone);
  let broken = false;
  let retestCloseTime: Date | null = null;
  const denied = (reason: string) => ({ canEnter: false, reason, retestCloseTime });
  if (session.time >= config.entryCutoff) return denied("ENTRY_CUTOFF");
  for (const candle of candles) {
    if (candle.isClosed === false || candle.closeTime > now ||
      localTime(candle.closeTime, config.timeZone).day !== session.day) continue;
    const close = new Big(candle.close);
    if (close.lt(config.entryLow) || new Big(candle.high).gte(config.takeProfit)) {
      broken = false;
      retestCloseTime = null;
    } else if (broken && new Big(candle.open).gte(config.entryLow) &&
      new Big(candle.low).lte(config.entryLow) && close.gt(config.entryLow)) {
      retestCloseTime = candle.closeTime;
    } else if (close.gt(config.entryLow)) broken = true;
  }
  if (!retestCloseTime) return denied(broken ? "WAITING_FOR_RETEST" : "WAITING_FOR_BREAKOUT");
  const price = new Big(quote);
  if (price.lt(config.entryLow) || price.gt(config.entryHigh)) return denied("OUTSIDE_ENTRY_BAND");
  return { canEnter: true, reason: "BREAKOUT_RETEST_CONFIRMED", retestCloseTime };
}

export function breakoutRetestExit(config: Pick<BreakoutRetestConfig, "stopLoss" | "takeProfit"> &
  Partial<Pick<BreakoutRetestConfig, "exitCutoff" | "timeZone">>, bid: string, now: Date,
  openedAt?: Date): "STOP_LOSS" | "TAKE_PROFIT" | "TIME_EXIT" | null {
  const price = new Big(bid);
  if (price.lte(config.stopLoss)) return "STOP_LOSS";
  if (price.gte(config.takeProfit)) return "TAKE_PROFIT";
  if (!config.exitCutoff) return null;
  const zone = config.timeZone || "UTC";
  const session = localTime(now, zone);
  return session.time >= config.exitCutoff || (openedAt &&
    localTime(openedAt, zone).day !== session.day) ? "TIME_EXIT" : null;
}
