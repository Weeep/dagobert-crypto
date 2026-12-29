import { backtestCandleWindow, MINUTE_MS } from "@/src/modules/market/backtest/retention";
import { binanceMinuteCandles } from "@/src/modules/market/backtest/BinanceMinuteCandles";
import { syncPaperMinutePrices, type MinutePage } from "./syncPaperMinutePrices";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { validateStrategyDefinition } from "@/src/modules/strategy/domain/StrategyDefinition";
import { isMarketInterval, MARKET_INTERVAL_MILLISECONDS } from "@/src/shared/domain/MarketInterval";
import { advancePaperTest, type PaperQuote, type PaperWorkerState } from "../domain/AdvancePaperTest";
import { PublicPaperMarket } from "./PublicPaperMarket";

type Market = Pick<PublicPaperMarket, "candles" | "quote">;
type Report = (event: { paperTestId?: string; kind: string; error?: string; opened?: number; closed?: number }) => void;
const statuses = ["ACTIVE", "EXIT_ONLY"] as const;

export class PrismaPaperWorker {
  constructor(private readonly db: PrismaClient, private readonly market: Market = new PublicPaperMarket(),
    private readonly report: Report = () => undefined, private readonly now = Date.now,
    private readonly minutePage: MinutePage | null = binanceMinuteCandles.page) {}

  async runOnce() {
    if (!this.minutePage) return this.runLegacyOnce();
    const fetchPage = this.minutePage;
    const { targetTo, targetFrom } = backtestCandleWindow(this.now());
    const end = +targetTo;
    const latest = end - MINUTE_MS;
    const candidates = await this.db.paperTest.findMany({
      where: { status: { in: [...statuses] }, archivedAt: null },
      select: { id: true, pairSymbol: true, timeframe: true, workerState: true,
        positions: { where: { status: "OPEN" }, select: { id: true } } },
      orderBy: { id: "asc" },
    });
    const groups = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const pairs = groups.get(candidate.pairSymbol) ?? [];
      pairs.push(candidate);
      groups.set(candidate.pairSymbol, pairs);
    }
    const first = (candidate: typeof candidates[number]) => {
      const state = candidate.workerState as PaperWorkerState | null;
      return Math.max(+targetFrom, state?.lastMinuteOpenTime === undefined ? latest :
        state.lastMinuteOpenTime + MINUTE_MS);
    };
    for (const [symbol, tests] of Array.from(groups)) {
      try {
        const start = Math.min(...tests.map(first));
        if (start >= end) continue;
        const batchEnd = Math.min(end, start + 120 * MINUTE_MS);
        const minutes = await syncPaperMinutePrices(this.db, symbol, start, batchEnd, fetchPage, end);
        const histories = new Map<string, Candle[]>();
        let legacyQuote: PaperQuote | undefined;
        if (batchEnd === end && tests.some(test => {
          const state = test.workerState as PaperWorkerState | null;
          return state?.legacyPricePositionIds?.length ||
            (state?.lastMinuteOpenTime === undefined && test.positions.length);
        })) {
          try { legacyQuote = await this.market.quote(symbol); }
          catch { this.report({ kind: "legacy-paper-quote-unavailable", error: symbol }); }
        }
        for (const test of tests) {
          try {
            if (!isMarketInterval(test.timeframe)) throw new Error("Unsupported paper interval");
            if (!histories.has(test.timeframe))
              histories.set(test.timeframe, await this.market.candles(symbol, test.timeframe, batchEnd));
            const history = histories.get(test.timeframe)!;
            let expected = first(test);
            for (const minute of minutes) {
              if (+minute.openTime < expected) continue;
              if (+minute.openTime !== expected) break;
              const observedAt = new Date(+minute.openTime + MINUTE_MS);
              const candles = history.filter(candle => candle.closeTime < observedAt);
              const interval = MARKET_INTERVAL_MILLISECONDS[test.timeframe];
              const expectedSignal = Math.floor(+observedAt / interval) * interval - interval;
              if (+(candles.at(-1)?.openTime ?? 0) !== expectedSignal) break;
              await this.apply(test.id, candles, { bid: minute.close, ask: minute.close, observedAt }, {
                openTime: minute.openTime, legacyQuote: +minute.openTime === latest ? legacyQuote : undefined,
              });
              expected += MINUTE_MS;
            }
          } catch (error) {
            this.report({ paperTestId: test.id, kind: "paper-test-unavailable",
              error: error instanceof Error ? error.message : "Paper test unavailable" });
          }
        }
      } catch (error) {
        this.report({ kind: "paper-minute-data-unavailable", error: error instanceof Error ? error.message : symbol });
      }
    }
    return candidates.length;
  }

  private async runLegacyOnce() {
    const candidates = await this.db.paperTest.findMany({
      where: { status: { in: [...statuses] }, archivedAt: null },
      select: { id: true, pairSymbol: true, timeframe: true },
      orderBy: { id: "asc" },
    });
    // Share market-data reads across tests, without sharing simulated balances.
    const candlesCache = new Map<string, Candle[]>();
    const quoteCache = new Map<string, PaperQuote>();
    const marketErrors = new Map<string, unknown>();
    for (const candidate of candidates) {
      try {
        const { id, pairSymbol, timeframe } = candidate;
        if (!isMarketInterval(timeframe)) throw new Error("Unsupported paper interval");
        const key = `${pairSymbol}:${timeframe}`;
        if (!candlesCache.has(key)) {
          try {
            candlesCache.set(key, await this.market.candles(pairSymbol, timeframe));
          } catch (error) {
            // Fixed stop/target/time exits can still use a fresh quote.
            candlesCache.set(key, []);
            this.report({ paperTestId: id, kind: "market-candles-unavailable",
              error: error instanceof Error ? error.message : "Candles unavailable" });
          }
        }
        if (marketErrors.has(pairSymbol)) throw marketErrors.get(pairSymbol);
        let quote = quoteCache.get(pairSymbol);
        if (!quote || this.now() - quote.observedAt.getTime() > 5_000) {
          try {
            quote = await this.market.quote(pairSymbol);
            quoteCache.set(pairSymbol, quote);
          } catch (error) {
            marketErrors.set(pairSymbol, error);
            throw error;
          }
        }
        await this.apply(id, candlesCache.get(key)!, quote);
      } catch (error) {
        this.report({ paperTestId: candidate.id, kind: "paper-test-unavailable",
          error: error instanceof Error ? error.message : "Unknown paper test error" });
      }
    }
    return candidates.length;
  }

  private async apply(id: string, candles: readonly Candle[], quote: PaperQuote,
    minuteExecution?: { openTime: Date; legacyQuote?: PaperQuote }) {
    const change = await this.db.$transaction(async tx => {
      // The lifecycle route takes the same lock. No entry can commit after
      // Deactivate wins the lock, and two workers cannot spend the same cash.
      await tx.$queryRaw`SELECT id FROM paper_tests WHERE id = ${id}::uuid FOR UPDATE`;
      if (!minuteExecution && Math.abs(this.now() - quote.observedAt.getTime()) > 15_000) throw new Error("Paper quote expired");
      const test = await tx.paperTest.findUnique({ where: { id }, include: { positions: {
        where: { status: "OPEN" }, orderBy: { openedAt: "asc" },
      } } });
      if (!test || test.archivedAt || (test.status !== "ACTIVE" && test.status !== "EXIT_ONLY")) return;
      if (!isMarketInterval(test.timeframe)) throw new Error("Unsupported paper interval");
      const checked = validateStrategyDefinition(test.strategyDefinition);
      if (!checked.ok) throw new Error("Invalid paper strategy snapshot");
      const config = {
        assignedBudget: test.assignedBudget.toString(), amountPerPosition: test.amountPerPosition.toString(),
        feeRate: test.feeRate.toString(), slippageRate: test.slippageRate.toString(),
      };
      const state = test.workerState && typeof test.workerState === "object" && !Array.isArray(test.workerState)
        ? test.workerState as PaperWorkerState : {};
      if (minuteExecution) {
        if (state.lastMinuteOpenTime === undefined) state.legacyPricePositionIds = test.positions.map(p => p.id);
        else if (+minuteExecution.openTime !== state.lastMinuteOpenTime + MINUTE_MS &&
            +minuteExecution.openTime !== +backtestCandleWindow(this.now()).targetFrom) return;
      }
      const next = advancePaperTest({
        status: state.pendingStrategyVersionId ? "EXIT_ONLY" : test.status, settings: config, definition: checked.definition, timeframe: test.timeframe,
        activatedAt: test.activatedAt, lastCandleOpenTime: test.lastCandleOpenTime,
        maxOpenPositions: test.maxOpenPositions, candles, quote, state, positionId: randomUUID, minuteExecution,
        portfolio: {
          initialCash: config.assignedBudget, cash: test.cash.toString(), reservations: [], closedPositions: [],
          realizedPnl: test.realizedPnl.toString(), totalFees: "0",
          openPositions: test.positions.map(p => ({
            id: p.id, entryPrice: p.entryPrice.toString(), quantity: p.quantity.toString(),
            entryNotional: p.entryNotional.toString(), entryFee: p.entryFee.toString(),
            openedAt: p.openedAt.toISOString(),
          })),
        },
      });
      if (!next.processed) return;
      for (const p of next.opened) await tx.paperPosition.create({ data: {
        id: p.id, paperTestId: id, quantity: p.quantity, entryPrice: p.entryPrice,
        entryFee: p.entryFee, entryNotional: p.entryNotional, openedAt: new Date(p.openedAt),
      } });
      for (const p of next.portfolio.closedPositions) await tx.paperPosition.update({
        where: { id: p.id }, data: { status: "CLOSED", closedAt: new Date(p.closedAt),
          exitPrice: p.exitPrice, exitFee: p.exitFee, pnl: p.realizedPnl,
          exitReason: next.exits.find(exit => exit.id === p.id)?.reason },
      });
      const pending = state.pendingStrategyVersionId && next.portfolio.openPositions.length === 0
        ? await tx.strategyVersion.findUnique({ where: { id: state.pendingStrategyVersionId } }) : null;
      const status = state.pendingStrategyVersionId && test.status === "ACTIVE" ? "ACTIVE" : next.status;
      await tx.paperTest.update({ where: { id }, data: {
        status, cash: next.portfolio.cash, realizedPnl: next.portfolio.realizedPnl,
        lastMarkPrice: quote.bid, lastCandleOpenTime: next.lastCandleOpenTime, workerState: next.state,
        ...(pending ? {
          strategyVersionId: pending.id, strategyDefinition: pending.definition as Prisma.InputJsonValue,
          workerState: minuteExecution ? { lastMinuteOpenTime: +minuteExecution.openTime, legacyPricePositionIds: [] } : Prisma.DbNull, lastCandleOpenTime: null,
          ...(status === "ACTIVE" ? { activatedAt: quote.observedAt } : {}),
        } : {}),
      } });
      return { paperTestId: id, kind: "paper-fill", opened: next.opened.length, closed: next.exits.length };
    });
    if (change && (change.opened || change.closed)) this.report(change);
  }
}
