import { outsideBacktestRetention, RETENTION_ERROR } from "@/src/modules/market/backtest/retention";
import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { isMarketInterval, MARKET_INTERVAL_MILLISECONDS } from "@/src/modules/market";
import { postgresRepositories } from "@/src/shared/composition/serverUseCases";

type CandleReader = Pick<typeof postgresRepositories.candleRepository, "findRange">;
type RequestedRow = { id: string; pairSymbol: string; timeframe: string };

export const createWorkbenchValidationHandler = (
  candles: CandleReader = postgresRepositories.candleRepository,
  authenticate: typeof authenticatedUserId = authenticatedUserId,
) => async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } });
  }
  if (!await authenticate(req, res)) return;
  const body = bodyRecord(req.body);
  const rows = body?.rows;
  const from = typeof body?.from === "string" ? new Date(body.from) : new Date(NaN);
  const to = typeof body?.to === "string" ? new Date(body.to) : new Date(NaN);
  if (!Array.isArray(rows) || !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to)
    return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Rows and a valid ascending date range are required" } });

  if (outsideBacktestRetention(from))
    return res.status(422).json({ error: { code: "BACKTEST_DATA_EXPIRED", message: RETENTION_ERROR } });
  const results = await Promise.all(rows.map(async (raw): Promise<object> => {
    const row = (bodyRecord(raw) ?? {}) as Partial<RequestedRow>;
    const timeframe = row.timeframe;
    if (typeof row.id !== "string" || typeof row.pairSymbol !== "string" || !row.pairSymbol ||
      typeof timeframe !== "string" || !isMarketInterval(timeframe))
      return { id: typeof row.id === "string" ? row.id : "", valid: false, firstCandle: false, lastCandle: false,
        message: "Select a market pair and timeframe." };
    const interval = MARKET_INTERVAL_MILLISECONDS[timeframe];
    const expectedFirst = new Date(Math.ceil(from.getTime() / interval) * interval);
    const expectedLast = new Date(Math.floor(to.getTime() / interval) * interval);
    if (body?.fullCoverage === true) {
      const expected = (expectedLast.getTime() - expectedFirst.getTime()) / interval + 1;
      if (expected < 1 || expected > 40_000 || expectedLast.getTime() + interval > Date.now()) {
        return { id: row.id, valid: false, missingCandles: 0,
          message: "Choose a range of up to 40,000 closed candles." };
      }
      const range = await candles.findRange(row.pairSymbol, timeframe, expectedFirst, expectedLast);
      const missingCandles = expected - range.length;
      return { id: row.id, valid: missingCandles === 0, missingCandles,
        message: missingCandles ? `${missingCandles} closed candles missing.` : "Candle coverage complete." };
    }
    const [firstBoundary, lastBoundary] = await Promise.all([
      candles.findRange(row.pairSymbol, timeframe, expectedFirst, expectedFirst),
      expectedFirst.getTime() === expectedLast.getTime()
        ? Promise.resolve([])
        : candles.findRange(row.pairSymbol, timeframe, expectedLast, expectedLast),
    ]);
    const firstCandle = firstBoundary[0]?.openTime.getTime() === expectedFirst.getTime();
    const lastCandle = expectedFirst.getTime() === expectedLast.getTime()
      ? firstCandle
      : lastBoundary[0]?.openTime.getTime() === expectedLast.getTime();
    return { id: row.id, valid: firstCandle && lastCandle, firstCandle, lastCandle,
      expectedFirst: expectedFirst.toISOString(), expectedLast: expectedLast.toISOString(),
      message: firstCandle && lastCandle ? "Both boundary candles are available." :
        `${firstCandle ? "First candle found" : "First candle missing"}; ${lastCandle ? "last candle found" : "last candle missing"}.` };
  }));
  return res.status(200).json({ results });
};

export default createWorkbenchValidationHandler();
