import type { BacktestCandleUpdate, Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { binanceMinuteCandles } from "./BinanceMinuteCandles";
import { MINUTE_MS } from "./retention";

const eligible = () => ({ OR: [
  { status: "QUEUED" as const },
  { status: "RUNNING" as const, updatedAt: { lt: new Date(Date.now() - 5 * MINUTE_MS) } },
] });
type Source = typeof binanceMinuteCandles;

export async function processBacktestCandleUpdate(
  db: PrismaClient, signal: AbortSignal, source: Source = binanceMinuteCandles,
) {
  const job = await db.backtestCandleUpdate.findFirst({
    where: eligible(), orderBy: { updatedAt: "asc" },
  });
  if (!job) return false;
  const lease = randomUUID();
  const claimed = await db.backtestCandleUpdate.updateMany({
    where: { pairSymbol: job.pairSymbol, ...eligible() },
    data: { status: "RUNNING", lease, error: null },
  });
  if (!claimed.count) return false;
  const run = { pairSymbol: job.pairSymbol, lease };
  try {
    await importWindow(db, job, lease, signal, source);
  } catch (error) {
    await db.backtestCandleUpdate.updateMany({
      where: run, data: { status: signal.aborted ? "QUEUED" : "FAILED", lease: null,
        error: signal.aborted ? null : "Candle update stopped. Run Update candles again to resume." },
    });
    if (!signal.aborted) console.error(`Backtest candle update failed for ${job.pairSymbol}:`,
      error instanceof Error ? error.message : "unknown error");
  }
  return true;
}

async function importWindow(db: PrismaClient, job: BacktestCandleUpdate,
  lease: string, signal: AbortSignal, source: Source) {
  const { pairSymbol, targetFrom, targetTo } = job;
  const run = { pairSymbol, lease };
  const expected = (+targetTo - +targetFrom) / MINUTE_MS;
  const report = async (data: {
    scanned?: number; present?: number; deleted?: { increment: number };
    coveredFrom?: Date | null; coveredTo?: Date | null; status?: "COMPLETE" | "INCOMPLETE"; lease?: null;
  }) => {
    signal.throwIfAborted();
    if (!(await db.backtestCandleUpdate.updateMany({ where: run, data })).count)
      throw new Error("Candle update lease lost.");
  };
  const write = <T>(action: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(async (tx) => {
      signal.throwIfAborted();
      if (!(await tx.backtestCandleUpdate.updateMany({ where: run, data: { updatedAt: new Date() } })).count)
        throw new Error("Candle update lease lost.");
      return action(tx);
    });
  const coverage = () => db.backtestMinuteCandle.aggregate({
    where: { pairSymbol, openTime: { gte: targetFrom, lt: targetTo } },
    _min: { openTime: true }, _max: { openTime: true }, _count: true,
  });
  // Batch retention work to keep locks and transaction logs bounded.
  for (;;) {
    signal.throwIfAborted();
    const removed = await write((tx) => tx.$executeRaw`
      DELETE FROM backtest_minute_candles WHERE pair_symbol = ${pairSymbol}
      AND open_time IN (
        SELECT open_time FROM backtest_minute_candles
        WHERE pair_symbol = ${pairSymbol} AND open_time < ${targetFrom}
        ORDER BY open_time LIMIT 10000
      )`);
    if (!removed) break;
    await report({ deleted: { increment: removed } });
  }
  const initial = await coverage();
  let present = initial._count;
  let coveredFrom = initial._min.openTime;
  let coveredTo = initial._max.openTime;
  await report({ present, scanned: 0, coveredFrom, coveredTo });
  const put = async (rows: Awaited<ReturnType<Source["page"]>>, start: number, end: number) => {
    signal.throwIfAborted();
    const batch = rows.filter(({ openTime }) => +openTime >= start && +openTime < end);
    if (!batch.length) return;
    const { count } = await write((tx) => tx.backtestMinuteCandle.createMany({ data: batch, skipDuplicates: true }));
    present += count;
    for (const { openTime } of batch) {
      if (!coveredFrom || openTime < coveredFrom) coveredFrom = openTime;
      if (!coveredTo || openTime > coveredTo) coveredTo = openTime;
    }
  };

  let from = +targetFrom;
  while (from < +targetTo) {
    const date = new Date(from);
    const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    const end = Math.min(+targetTo, nextMonth);
    const readTimes = async () => new Set((await db.backtestMinuteCandle.findMany({
      where: { pairSymbol, openTime: { gte: new Date(from), lt: new Date(end) } },
      select: { openTime: true },
    })).map(({ openTime }) => +openTime));
    let times = await readTimes();
    const missing = (end - from) / MINUTE_MS - times.size;
    if (missing >= 1440 && nextMonth <= +targetTo) {
      const rows = await source.archive(pairSymbol, date.toISOString().slice(0, 7), signal);
      for (let offset = 0; offset < rows.length; offset += 1000) {
        await put(rows.slice(offset, offset + 1000), from, end);
        await report({ present, coveredFrom, coveredTo });
      }
      if (rows.length) times = await readTimes();
    }
    let cursor = from;
    while (cursor < end) {
      signal.throwIfAborted();
      if (times.has(cursor)) {
        cursor += MINUTE_MS;
        continue;
      }
      let pageEnd = cursor + MINUTE_MS;
      while (pageEnd < end && pageEnd - cursor < 1000 * MINUTE_MS && !times.has(pageEnd))
        pageEnd += MINUTE_MS;
      await put(await source.page(pairSymbol, cursor, pageEnd, signal), cursor, pageEnd);
      cursor = pageEnd;
      await report({ scanned: (cursor - +targetFrom) / MINUTE_MS, present, coveredFrom, coveredTo });
      await sleep(175, undefined, { signal });
    }
    from = end;
    await report({ scanned: (from - +targetFrom) / MINUTE_MS, present, coveredFrom, coveredTo });
  }
  const final = await coverage();
  await report({ scanned: expected, present: final._count, coveredFrom: final._min.openTime,
    coveredTo: final._max.openTime, status: final._count === expected ? "COMPLETE" : "INCOMPLETE", lease: null });
}
