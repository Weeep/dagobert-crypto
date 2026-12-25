import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { BackfillCandlesUseCase, isMarketInterval, MARKET_INTERVAL_MILLISECONDS } from "@/src/modules/market";
import { BinanceRestMarketDataSource } from "@/src/modules/market/infrastructure/binance/BinanceRestMarketDataSource";
import { binanceClient } from "@/src/modules/exchange/infrastructure/binanceClient";
import { postgresRepositories } from "@/src/shared/composition/serverUseCases";

const activeUsers = new Set<string>();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { message: "Method not allowed" } });
  }
  const userId = await authenticatedUserId(req, res);
  if (!userId) return;
  const body = bodyRecord(req.body);
  const { pairSymbol, timeframe } = body ?? {};
  if (typeof pairSymbol !== "string" || !/^[A-Z0-9]+USDC$/.test(pairSymbol) ||
      typeof timeframe !== "string" || !isMarketInterval(timeframe)) {
    return res.status(400).json({ error: { message: "Select a USDC pair and a supported timeframe." } });
  }
  const interval = MARKET_INTERVAL_MILLISECONDS[timeframe];
  const from = typeof body?.from === "string" ? Date.parse(body.from) : NaN;
  const to = typeof body?.to === "string" ? Date.parse(body.to) : NaN;
  const start = Math.ceil(from / interval) * interval;
  const end = (Math.floor(to / interval) + 1) * interval;
  const expected = (end - start) / interval;
  if (!Number.isFinite(expected) || expected < 1 || expected > 40_000 || end > Date.now()) {
    return res.status(400).json({ error: { message: "Choose a range of up to 40,000 closed candles." } });
  }
  if (activeUsers.has(userId)) {
    return res.status(409).json({ error: { message: "A candle download is already running." } });
  }
  activeUsers.add(userId);
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try {
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    const send = (event: object) => {
      if (!res.destroyed) res.write(JSON.stringify(event) + "\n");
    };
    send({ type: "progress", percent: 0, saved: 0 });
    const repository = postgresRepositories.candleRepository;
    const backfill = new BackfillCandlesUseCase(repository, repository, new BinanceRestMarketDataSource(binanceClient));
    let saved = 0;
    const result = await backfill.execute({
      pairSymbol, interval: timeframe, start: new Date(start), end: new Date(end), maxPages: 100,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
      onProgress: (event) => {
        if (event.type !== "page-saved") return;
        saved += event.saved;
        const percent = Math.min(99, Math.floor(100 * (event.range.end.getTime() - start) / (end - start)));
        send({ type: "progress", percent, saved });
      },
    });
    send({ type: "done", percent: 100, saved: result.candlesSaved, remaining: result.missingCandlesRemaining });
  } catch {
    if (!res.headersSent) return res.status(502).json({ error: { message: "Candle download failed." } });
    if (!res.destroyed) res.write(JSON.stringify({ type: "error", message: "Candle download failed. Try again." }) + "\n");
  } finally {
    res.off("close", abort);
    activeUsers.delete(userId);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}
