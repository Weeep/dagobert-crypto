import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { Candle } from "@/src/modules/market/domain/Candle";
import { validateStrategyDefinition } from "@/src/modules/strategy/domain/StrategyDefinition";
import { isMarketInterval } from "@/src/shared/domain/MarketInterval";
import { advancePaperTest, type PaperQuote, type PaperWorkerState } from "../domain/AdvancePaperTest";
import { PublicPaperMarket } from "./PublicPaperMarket";

type Market = Pick<PublicPaperMarket, "candles" | "quote">;
type Report = (event: { paperTestId?: string; kind: string; error?: string; opened?: number; closed?: number }) => void;
const statuses = ["ACTIVE", "EXIT_ONLY"] as const;

export class PrismaPaperWorker {
  constructor(private readonly db: PrismaClient, private readonly market: Market = new PublicPaperMarket(),
    private readonly report: Report = () => undefined, private readonly now = Date.now) {}

  async runOnce() {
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

  private async apply(id: string, candles: readonly Candle[], quote: PaperQuote) {
    const change = await this.db.$transaction(async tx => {
      // The lifecycle route takes the same lock. No entry can commit after
      // Deactivate wins the lock, and two workers cannot spend the same cash.
      await tx.$queryRaw`SELECT id FROM paper_tests WHERE id = ${id}::uuid FOR UPDATE`;
      if (Math.abs(this.now() - quote.observedAt.getTime()) > 15_000) throw new Error("Paper quote expired");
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
      const next = advancePaperTest({
        status: state.pendingStrategyVersionId ? "EXIT_ONLY" : test.status, settings: config, definition: checked.definition, timeframe: test.timeframe,
        activatedAt: test.activatedAt, lastCandleOpenTime: test.lastCandleOpenTime,
        maxOpenPositions: test.maxOpenPositions, candles, quote, state, positionId: randomUUID,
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
          workerState: Prisma.DbNull, lastCandleOpenTime: null,
          ...(status === "ACTIVE" ? { activatedAt: quote.observedAt } : {}),
        } : {}),
      } });
      return { paperTestId: id, kind: "paper-fill", opened: next.opened.length, closed: next.exits.length };
    });
    if (change && (change.opened || change.closed)) this.report(change);
  }
}
