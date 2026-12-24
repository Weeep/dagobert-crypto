import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Candle } from "@/src/modules/market/domain/Candle";

test("paper worker fills from live quotes, deduplicates, and exits a deactivated lot", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
  const { PrismaPaperWorker } = await import("@/src/modules/paper/infrastructure/PrismaPaperWorker");
  const suffix = randomUUID();
  const user = await prisma.user.create({ data: { email: `${suffix}@paper.example.test`, passwordHash: "test" } });
  const symbol = `QA${suffix.slice(0, 8).toUpperCase()}USDC`;
  let clock = new Date("2026-12-24T11:31:00Z");
  const definition = {
    schemaVersion: 1, name: "Breakout worker fixture",
    entry: { indicator: "RSI", period: 14, operator: "LT", value: 30 },
    exit: { indicator: "RSI", period: 14, operator: "GT", value: 70 },
    breakoutRetest: { entryLow: "10", entryHigh: "10.5", stopLoss: "9", takeProfit: "13",
      entryCutoff: "18:00", exitCutoff: "20:00", timeZone: "Europe/Budapest" },
  };
  const makeCandle = (openTime: string, open: string, high: string, low: string, close: string): Candle => ({
    id: randomUUID(), pairSymbol: symbol, interval: "15m", openTime: new Date(openTime),
    closeTime: new Date(Date.parse(openTime) + 900_000 - 1), open, high, low, close,
    volume: "100", quoteVolume: "1000", trades: 1, isClosed: true, source: "TEST", receivedAt: clock,
  });
  const candles = [
    makeCandle("2026-12-24T11:00:00Z", "9.8", "10.4", "9.7", "10.2"),
    makeCandle("2026-12-24T11:15:00Z", "10.2", "10.3", "10", "10.1"),
  ];
  try {
    await prisma.pair.create({ data: { symbol, decimals: 8 } });
    const strategy = await prisma.strategy.create({ data: { userId: user.id, name: definition.name,
      versions: { create: { version: 1, definition } } }, include: { versions: true } });
    const row = await prisma.paperTest.create({ data: { userId: user.id, name: "Worker", pairSymbol: symbol,
      assignedBudget: "25", amountPerPosition: "10", maxOpenPositions: 1, cash: "25", timeframe: "15m",
      status: "ACTIVE", strategyDefinition: definition, strategyVersionId: strategy.versions[0].id,
      activatedAt: new Date("2026-12-24T10:59:00Z"),
    } });
    let bid = "10.49", ask = "10.5";
    const market = { quote: async () => ({ bid, ask, observedAt: clock }), candles: async () => candles };
    const worker = () => new PrismaPaperWorker(prisma, market, undefined, () => clock.getTime());
    // The raw ask is at the top of the band, but the simulated fill
    // including adverse slippage would exceed it.
    await worker().runOnce();
    assert.equal(await prisma.paperPosition.count({ where: { paperTestId: row.id } }), 0);
    clock = new Date("2026-12-24T11:31:30Z");
    bid = "10.19"; ask = "10.2";
    await Promise.all([worker().runOnce(), worker().runOnce()]);
    let saved = await prisma.paperTest.findUniqueOrThrow({ where: { id: row.id }, include: { positions: true } });
    assert.equal(saved.positions.length, 1);
    assert.equal(saved.cash.toString(), "15");
    assert.equal(saved.positions[0].entryPrice.toString(), "10.2102");
    assert.equal(saved.positions[0].status, "OPEN");

    // A restart and a later quote cannot repeat the same confirmation, even
    // with an increased open-position cap.
    await prisma.paperTest.update({ where: { id: row.id }, data: { maxOpenPositions: 2 } });
    clock = new Date("2026-12-24T11:32:00Z");
    await worker().runOnce();
    assert.equal(await prisma.paperPosition.count({ where: { paperTestId: row.id } }), 1);

    await prisma.paperTest.update({ where: { id: row.id }, data: { status: "EXIT_ONLY" } });
    clock = new Date("2026-12-24T11:33:00Z");
    bid = "13.05"; ask = "13.06";
    await worker().runOnce();
    saved = await prisma.paperTest.findUniqueOrThrow({ where: { id: row.id }, include: { positions: true } });
    assert.equal(saved.status, "INACTIVE");
    assert.equal(saved.positions.length, 1);
    assert.equal(saved.positions[0].exitReason, "TAKE_PROFIT");
    assert.equal(saved.positions[0].status, "CLOSED");
    assert.ok(saved.realizedPnl.gt("0"));
    assert.ok(saved.cash.eq(saved.realizedPnl.plus("25")));
  } finally {
    await prisma.paperTest.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.pair.deleteMany({ where: { symbol } });
  }
});
