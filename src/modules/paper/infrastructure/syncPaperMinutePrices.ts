import type { PrismaClient } from "@prisma/client";
import { binanceMinuteCandles } from "@/src/modules/market/backtest/BinanceMinuteCandles";
import { backtestCandleWindow, MINUTE_MS } from "@/src/modules/market/backtest/retention";

export type MinutePage = typeof binanceMinuteCandles.page;

export async function syncPaperMinutePrices(db: PrismaClient, symbol: string, start: number, end: number,
  fetchPage: MinutePage = binanceMinuteCandles.page, retentionEnd = end) {
  return db.$transaction(async tx => {
    // All workers sharing this database coordinate requests for the same pair.
    const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('dagobert:paper-minute'), hashtext(${symbol})) AS locked`;
    if (!lock?.locked) return [];
    const read = () => tx.backtestMinuteCandle.findMany({
      where: { pairSymbol: symbol, openTime: { gte: new Date(start), lt: new Date(end) } },
      select: { openTime: true, close: true }, orderBy: { openTime: "asc" },
    });
    let rows = await read();
    const missing = new Set(rows.map(({ openTime }) => +openTime));
    let inserted = 0;
    for (let cursor = start; cursor < end;) {
      if (missing.has(cursor)) {
        cursor += MINUTE_MS;
        continue;
      }
      let next = cursor + MINUTE_MS;
      while (next < end && !missing.has(next)) next += MINUTE_MS;
      const candles = await fetchPage(symbol, cursor, next, AbortSignal.timeout(35_000));
      if (candles.length) inserted += (await tx.backtestMinuteCandle.createMany({ data: candles, skipDuplicates: true })).count;
      cursor = next;
    }
    if (inserted) {
      // The newest closed minute opened at end - 1m. Remove that minute's
      // two-year anniversary and everything earlier for this pair only.
      const cutoff = backtestCandleWindow(retentionEnd).targetFrom;
      await tx.backtestMinuteCandle.deleteMany({ where: { pairSymbol: symbol, openTime: { lt: cutoff } } });
      rows = await read();
    }
    return rows.map(({ openTime, close }) => ({ openTime, close: close.toString() }));
  }, { timeout: 55_000 });
}
