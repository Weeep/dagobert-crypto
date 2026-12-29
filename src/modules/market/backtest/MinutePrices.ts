import type { PrismaClient } from "@prisma/client";
import { MINUTE_MS } from "./retention";

export type MinutePrice = { openTime: Date; close: string };
export type ReadMinutePrices = (symbol: string, from: Date, to: Date) => AsyncIterable<MinutePrice>;

export function minutePriceReader(db: PrismaClient): ReadMinutePrices {
  return async function* (symbol, from, to) {
    const first = Math.ceil(+from / MINUTE_MS) * MINUTE_MS;
    const end = Math.floor(+to / MINUTE_MS) * MINUTE_MS;
    for (let cursor = first; cursor <= end;) {
      const bound = Math.min(end, cursor + 1999 * MINUTE_MS);
      const rows = await db.backtestMinuteCandle.findMany({
        where: { pairSymbol: symbol, openTime: { gte: new Date(cursor), lte: new Date(bound) } },
        orderBy: { openTime: "asc" }, select: { openTime: true, close: true },
      });
      if (rows.length !== (bound - cursor) / MINUTE_MS + 1 ||
          rows.some((row, index) => +row.openTime !== cursor + index * MINUTE_MS))
        throw new Error(`${symbol}: missing 1-minute candles. In Config → Backtest Pairs select Update candles.`);
      for (const row of rows) yield { openTime: row.openTime, close: row.close.toString() };
      cursor = bound + MINUTE_MS;
    }
  };
}
