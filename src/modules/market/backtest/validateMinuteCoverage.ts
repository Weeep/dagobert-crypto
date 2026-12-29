import { prisma } from "@/src/shared/infrastructure/prisma/prisma";
import { MINUTE_MS } from "./retention";

export type MinuteCoverage = {
  valid: boolean;
  missingCandles: number;
  message: string;
};

export async function validateMinuteCoverage(
  symbols: readonly string[], from: Date, to: Date, db = prisma,
): Promise<Map<string, MinuteCoverage>> {
  if (!symbols.length) return new Map();
  const first = Math.ceil(+from / MINUTE_MS) * MINUTE_MS;
  const last = Math.floor(+to / MINUTE_MS) * MINUTE_MS;
  const expected = (last - first) / MINUTE_MS + 1;
  if (expected < 1 || last + MINUTE_MS > Date.now()) {
    return new Map(symbols.map((symbol) => [symbol, {
      valid: false, missingCandles: 0, message: "Choose a range containing only closed 1-minute candles.",
    }]));
  }
  const pairs = await db.pair.findMany({
    where: { symbol: { in: [...symbols] }, markedForBacktest: true },
    select: { symbol: true },
  });
  const marked = new Set(pairs.map(({ symbol }) => symbol));
  const counts = await db.backtestMinuteCandle.groupBy({
    by: ["pairSymbol"],
    where: { pairSymbol: { in: Array.from(marked) }, openTime: { gte: new Date(first), lte: new Date(last) } },
    _count: true,
  });
  const bySymbol = new Map(counts.map(({ pairSymbol, _count }) => [pairSymbol, _count]));
  return new Map(symbols.map((symbol) => {
    if (!marked.has(symbol)) return [symbol, {
      valid: false, missingCandles: 0, message: "This pair is not marked for backtest.",
    }];
    const missingCandles = expected - (bySymbol.get(symbol) ?? 0);
    return [symbol, {
      valid: missingCandles === 0, missingCandles,
      message: missingCandles ? `${missingCandles.toLocaleString("en-US")} 1-minute candles missing.` :
        "1-minute candle coverage complete.",
    }];
  }));
}
