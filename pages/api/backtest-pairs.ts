import type { NextApiRequest, NextApiResponse } from "next";
import { bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { backtestCandleWindow } from "@/src/modules/market/backtest/retention";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";
import { withAuth } from "@/utils/auth";

async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "GET") {
      const pairs = await prisma.pair.findMany({
        where: { markedForBacktest: true }, orderBy: { symbol: "asc" },
        select: { symbol: true, backtestCandleUpdate: {
          select: { status: true, targetFrom: true, targetTo: true, coveredFrom: true,
            coveredTo: true, present: true, scanned: true, deleted: true, error: true },
        } },
      });
      return res.status(200).json({ pairs });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ error: { message: "Method not allowed." } });
    }
    const symbol = bodyRecord(req.body)?.symbol;
    if (typeof symbol !== "string" || !/^[A-Z0-9]{2,30}$/.test(symbol))
      return res.status(400).json({ error: { message: "Invalid pair." } });
    const queued = await prisma.$transaction(async (tx) => {
      const [pair] = await tx.$queryRaw<{ marked_for_backtest: boolean }[]>`
        SELECT marked_for_backtest FROM pairs WHERE symbol = ${symbol} FOR UPDATE`;
      if (!pair?.marked_for_backtest) return false;
      const previous = await tx.backtestCandleUpdate.findUnique({ where: { pairSymbol: symbol } });
      if (previous?.status === "QUEUED" || previous?.status === "RUNNING") return true;
      const parameters = { ...backtestCandleWindow(), status: "QUEUED" as const };
      await tx.backtestCandleUpdate.upsert({
        where: { pairSymbol: symbol }, create: { pairSymbol: symbol, ...parameters },
        update: { ...parameters, scanned: 0, deleted: 0, error: null, lease: null },
      });
      return true;
    });
    if (!queued) return res.status(404).json({ error: { message: "Mark this pair for backtest first." } });
    return res.status(202).json({ queued });
  } catch {
    return res.status(500).json({ error: { message: "Backtest candle update is unavailable." } });
  }
}

export default withAuth(handler);
