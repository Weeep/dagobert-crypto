import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { isMarketInterval } from "@/src/modules/market";
import { outsideBacktestRetention, RETENTION_ERROR } from "@/src/modules/market/backtest/retention";
import { validateMinuteCoverage } from "@/src/modules/market/backtest/validateMinuteCoverage";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } });
  }
  if (!await authenticatedUserId(req, res)) return;
  const body = bodyRecord(req.body);
  const rows = body?.rows;
  const from = typeof body?.from === "string" ? new Date(body.from) : new Date(NaN);
  const to = typeof body?.to === "string" ? new Date(body.to) : new Date(NaN);
  if (!Array.isArray(rows) || !Number.isFinite(+from) || !Number.isFinite(+to) || from > to)
    return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Rows and a valid ascending date range are required" } });
  if (outsideBacktestRetention(from))
    return res.status(422).json({ error: { code: "BACKTEST_DATA_EXPIRED", message: RETENTION_ERROR } });

  const requested = rows.map((raw) => {
    const row = bodyRecord(raw);
    return {
      id: typeof row?.id === "string" ? row.id : "",
      symbol: typeof row?.pairSymbol === "string" && typeof row.timeframe === "string" &&
        isMarketInterval(row.timeframe) ? row.pairSymbol : "",
    };
  });
  try {
    const symbols = Array.from(new Set(requested.map(({ symbol }) => symbol).filter(Boolean)));
    const coverage = await validateMinuteCoverage(symbols, from, to);
    return res.status(200).json({ results: requested.map(({ id, symbol }) => ({
      id, ...(coverage.get(symbol) ?? { valid: false, missingCandles: 0, message: "Select a pair and timeframe." }),
    })) });
  } catch {
    return res.status(500).json({ error: { message: "Could not check 1-minute candle coverage." } });
  }
}
