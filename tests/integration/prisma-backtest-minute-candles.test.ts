import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { processBacktestCandleUpdate } from "@/src/modules/market/backtest/updateMinuteCandles";
import { backtestCandleWindow, MINUTE_MS } from "@/src/modules/market/backtest/retention";

test("backtest retention uses calendar years and excludes the live minute", () => {
  const { targetFrom, targetTo } = backtestCandleWindow(Date.parse("2028-02-29T12:34:56Z"));
  assert.equal(targetFrom.toISOString(), "2026-02-28T12:34:00.000Z");
  assert.equal(targetTo.toISOString(), "2028-02-29T12:34:00.000Z");
});

test("backtest candle worker fills only missing minutes and prunes the selected pair", {
  skip: !process.env.DATABASE_URL,
}, async () => {
  const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
  const pairSymbol = `QA${randomUUID().slice(0, 8).toUpperCase()}USDC`;
  const start = Date.parse("2026-12-29T09:00:00Z");
  const minute = (offset: number) => new Date(start + offset * MINUTE_MS);
  const candle = (offset: number) => ({ pairSymbol, openTime: minute(offset), open: "10", high: "11",
    low: "9", close: "10", volume: "100", quoteVolume: "1000", trades: 1 });
  await prisma.pair.create({ data: { symbol: pairSymbol, decimals: 8, markedForBacktest: true } });
  try {
    await prisma.backtestMinuteCandle.createMany({ data: [candle(-1), candle(0), candle(2)] });
    await prisma.backtestCandleUpdate.create({ data: { pairSymbol, status: "QUEUED",
      targetFrom: minute(0), targetTo: minute(4) } });
    const requested: number[][] = [];
    let complete = false;
    const source = {
      async archive() { throw new Error("Recent small gaps should use REST"); },
      async page(symbol: string, from: number, to: number) {
        assert.equal(symbol, pairSymbol);
        requested.push([from, to]);
        if (from === +minute(3) && !complete) return [];
        return [candle((from - start) / MINUTE_MS)];
      },
    };
    const signal = new AbortController().signal;
    assert.equal(await processBacktestCandleUpdate(prisma, signal, source), true);
    let status = await prisma.backtestCandleUpdate.findUniqueOrThrow({ where: { pairSymbol } });
    assert.equal(status.status, "INCOMPLETE");
    assert.equal(status.present, 3);
    assert.equal(status.deleted, 1);
    assert.equal(status.scanned, 4);
    assert.deepEqual(requested, [[+minute(1), +minute(2)], [+minute(3), +minute(4)]]);
    assert.equal(await prisma.backtestMinuteCandle.count({ where: { pairSymbol, openTime: { lt: minute(0) } } }), 0);

    complete = true;
    requested.length = 0;
    await prisma.backtestCandleUpdate.update({ where: { pairSymbol }, data: { status: "QUEUED" } });
    assert.equal(await processBacktestCandleUpdate(prisma, signal, source), true);
    status = await prisma.backtestCandleUpdate.findUniqueOrThrow({ where: { pairSymbol } });
    assert.equal(status.status, "COMPLETE");
    assert.equal(status.present, 4);
    assert.equal(+status.coveredFrom!, +minute(0));
    assert.equal(+status.coveredTo!, +minute(3));
    assert.deepEqual(requested, [[+minute(3), +minute(4)]]);
  } finally {
    await prisma.backtestMinuteCandle.deleteMany({ where: { pairSymbol } });
    await prisma.pair.delete({ where: { symbol: pairSymbol } });
  }
});
