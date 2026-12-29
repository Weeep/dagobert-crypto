import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { MARKET_INTERVAL_MILLISECONDS, type MarketInterval } from "@/src/shared/domain/MarketInterval";
import { MINUTE_MS } from "./retention";

export type PrepareSignalCandles = (symbol: string, interval: MarketInterval, from: Date, to: Date) => Promise<void>;

export function signalCandlePreparer(db: PrismaClient): PrepareSignalCandles {
  return async (symbol, interval, from, to) => {
    const ms = MARKET_INTERVAL_MILLISECONDS[interval];
    const first = Math.ceil(+from / ms) * ms;
    const last = Math.floor(+to / ms) * ms;
    if (first > last) return;
    const existing = new Set((await db.candle.findMany({
      where: { pairSymbol: symbol, interval, isClosed: true, openTime: { gte: new Date(first), lte: new Date(last) } },
      select: { openTime: true },
    })).map(row => +row.openTime));
    for (let cursor = first; cursor <= last;) {
      if (existing.has(cursor)) {
        cursor += ms;
        continue;
      }
      const start = cursor;
      do { cursor += ms; } while (cursor <= last && !existing.has(cursor));
      const rows = await db.$queryRaw<{ bucket: Date; open: string; high: string; low: string;
        close: string; volume: string; quote_volume: string; trades: number }[]>`
        WITH candles AS (
          SELECT *, to_timestamp(floor(extract(epoch FROM open_time) / ${ms / 1000}) * ${ms / 1000}) AS bucket
          FROM backtest_minute_candles
          WHERE pair_symbol = ${symbol} AND open_time >= ${new Date(start)} AND open_time < ${new Date(cursor)}
        )
        SELECT bucket, (array_agg(open ORDER BY open_time))[1]::text AS open, max(high)::text AS high,
          min(low)::text AS low, (array_agg(close ORDER BY open_time DESC))[1]::text AS close,
          sum(volume)::text AS volume, sum(quote_volume)::text AS quote_volume, sum(trades)::int AS trades
        FROM candles GROUP BY bucket HAVING count(*) = ${ms / MINUTE_MS} ORDER BY bucket`;
      const candles: Candle[] = rows.map(row => ({
        id: randomUUID(), pairSymbol: symbol, interval, openTime: row.bucket,
        closeTime: new Date(+row.bucket + ms - 1), open: row.open, high: row.high, low: row.low, close: row.close,
        volume: row.volume, quoteVolume: row.quote_volume, trades: row.trades, isClosed: true,
        source: "BINANCE", receivedAt: new Date(),
      }));
      for (let offset = 0; offset < candles.length; offset += 500)
        await db.candle.createMany({ data: candles.slice(offset, offset + 500), skipDuplicates: true });
    }
  };
}
