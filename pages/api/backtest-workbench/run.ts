import { validateMinuteCoverage } from "@/src/modules/market/backtest/validateMinuteCoverage";
import { outsideBacktestRetention, RETENTION_ERROR } from "@/src/modules/market/backtest/retention";
import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { runWorkbench, workbenchExecution } from "@/src/modules/bot/application/BacktestWorkbench";
import { isMarketInterval } from "@/src/modules/market";
import { postgresRepositories } from "@/src/shared/composition/serverUseCases";

export const config = { api: { responseLimit: false } };

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: { message: "Method not allowed" } }); }
  const userId = await authenticatedUserId(req, res); if (!userId) return;
  const body = bodyRecord(req.body); const rows = body?.rows;
  const from = typeof body?.from === "string" ? new Date(body.from) : new Date(NaN);
  const to = typeof body?.to === "string" ? new Date(body.to) : new Date(NaN);
  if (!body || !Array.isArray(rows) || !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to)
    return res.status(400).json({ error: { message: "Strategy, rows, and a valid ascending range are required" } });
  if (outsideBacktestRetention(from))
    return res.status(422).json({ error: { code: "BACKTEST_DATA_EXPIRED", message: RETENTION_ERROR } });
  const parsedRows = rows.flatMap((raw) => {
    const row = bodyRecord(raw);
    return row && typeof row.id === "string" && typeof row.pairSymbol === "string" &&
      typeof row.timeframe === "string" && isMarketInterval(row.timeframe)
      ? [{ id: row.id, pairSymbol: row.pairSymbol, timeframe: row.timeframe }] : [];
  });
  if (!parsedRows.length || parsedRows.length !== rows.length)
    return res.status(400).json({ error: { message: "Every row needs a supported pair and timeframe" } });
  try {
    const symbols = Array.from(new Set(parsedRows.map(({ pairSymbol }) => pairSymbol)));
    const coverage = await validateMinuteCoverage(symbols, from, to);
    const invalid = symbols.find((symbol) => !coverage.get(symbol)?.valid);
    if (invalid) {
      const result = coverage.get(invalid);
      return res.status(422).json({ error: { message: `${invalid}: ${result?.message ?? "Missing 1-minute coverage."}`,
        code: result?.missingCandles ? "MINUTE_CANDLES_MISSING" : "INVALID_BACKTEST_PAIR_OR_RANGE" } });
    }
    let definition = body.definition;
    let strategyId: string | undefined;
    let strategyVersionId: string | undefined;
    if (typeof body.strategyId === "string" && typeof body.strategyVersionId === "string") {
      const strategy = await postgresRepositories.strategyRepository.findById(body.strategyId);
      const version = strategy?.versions.find((item) => item.id === body.strategyVersionId);
      if (strategy?.userId !== userId || !version) {
        return res.status(404).json({ error: { message: "Strategy version not found" } });
      }
      definition = version.definition;
      strategyId = strategy.id;
      strategyVersionId = version.id;
    }
    const execution = workbenchExecution(body.balance, body.perTrade);
    return res.status(200).json(await runWorkbench({ userId, definition, from, to,
      rows: parsedRows, execution, strategyId, strategyVersionId }, postgresRepositories.candleRepository));
  }
  catch (error) { return res.status(422).json({ error: { message: error instanceof Error ? error.message : "Backtest failed" } }); }
}
