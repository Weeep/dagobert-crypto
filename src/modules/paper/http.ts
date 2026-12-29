import { Prisma, type PaperTest, type PaperPosition } from "@prisma/client";
import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { validateStrategyDefinition } from "@/src/modules/strategy/domain/StrategyDefinition";
import { isMarketInterval } from "@/src/shared/domain/MarketInterval";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const fail = (res: NextApiResponse, status: number, message: string) => res.status(status).json({ error: { message } });
const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
function money(v: unknown) {
  const s = str(v);
  return /^\d{1,20}(?:\.\d{1,18})?$/.test(s) ? new Prisma.Decimal(s) : null;
}

function summary(row: PaperTest & { positions: PaperPosition[]; _count: { positions: number }; pair: { decimals: number } }) {
  let openCount = 0;
  let openValue = new Prisma.Decimal(0), unrealized = new Prisma.Decimal(0);
  for (const p of row.positions) {
    if (p.status !== "OPEN") continue;
    openCount++;
    const value = p.quantity.mul(row.lastMarkPrice ?? p.entryPrice);
    openValue = openValue.plus(value);
    unrealized = unrealized.plus(value.minus(p.entryNotional).minus(p.entryFee));
  }
  const { id, name, pairSymbol, assignedBudget, amountPerPosition, maxOpenPositions, strategyVersionId,
    timeframe, status, cash, realizedPnl, updatedAt, archivedAt } = row;
  const worker = bodyRecord(row.workerState);
  const lastCheckedAt = typeof worker?.lastObservedAt === "number" && Number.isFinite(worker.lastObservedAt) &&
    Math.abs(worker.lastObservedAt) <= 8.64e15 ? new Date(worker.lastObservedAt).toISOString() : null;
  return { lastCheckedAt, lastDecision: typeof worker?.lastDecision === "string" ? worker.lastDecision : null,
    id, name, pairSymbol, assignedBudget: assignedBudget.toString(), amountPerPosition: amountPerPosition.toString(),
    maxOpenPositions, strategyVersionId, timeframe, status, cash: cash.toString(),
    openCount, totalCount: row._count.positions, quantityDecimals: row.pair.decimals,
    equity: cash.plus(openValue).toString(), realizedPnl: realizedPnl.toString(), unrealizedPnl: unrealized.toString(),
    updatedAt: updatedAt.toISOString(), archivedAt: archivedAt?.toISOString() ?? null };
}

function position(p: PaperPosition) {
  return { id: p.id, status: p.status, openedAt: p.openedAt.toISOString(), closedAt: p.closedAt?.toISOString() ?? null,
    quantity: p.quantity.toString(), entryPrice: p.entryPrice.toString(), exitPrice: p.exitPrice?.toString() ?? null,
    pnl: p.pnl?.toString() ?? null, entryFee: p.entryFee.toString(), exitFee: p.exitFee?.toString() ?? null };
}

const summaryRelations = { _count: { select: { positions: true } }, pair: { select: { decimals: true } } };
const openPositions = { ...summaryRelations, positions: { where: { status: "OPEN" as const } } };
export async function paperTestsHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return fail(res, 405, "Method not allowed");
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    const userId = await authenticatedUserId(req, res);
    if (!userId) return;
    if (req.method === "GET") {
      const rows = await prisma.paperTest.findMany({
        where: { userId }, include: openPositions, orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      return res.status(200).json({ tests: rows.map(summary) });
    }
    const b = bodyRecord(req.body);
    const name = str(b?.name), pairSymbol = str(b?.pairSymbol).toUpperCase(), timeframe = str(b?.timeframe);
    const strategyVersionId = str(b?.strategyVersionId);
    const assignedBudget = money(b?.assignedBudget), amountPerPosition = money(b?.amountPerPosition);
    const maxOpenPositions = b?.maxOpenPositions;
    if (!name || name.length > 120 || !/^[A-Z0-9]+USDC$/.test(pairSymbol) || !isMarketInterval(timeframe) ||
      !uuid.test(strategyVersionId) || !assignedBudget?.gt(0) || !amountPerPosition?.gt(0) ||
      amountPerPosition.gt(assignedBudget) || typeof maxOpenPositions !== "number" ||
      !Number.isSafeInteger(maxOpenPositions) || maxOpenPositions < 1 || maxOpenPositions > 2_147_483_647)
      return fail(res, 400, "Invalid paper test configuration");
    const [pair, version] = await Promise.all([
      prisma.pair.findUnique({ where: { symbol: pairSymbol }, select: { symbol: true } }),
      prisma.strategyVersion.findFirst({ where: { id: strategyVersionId, strategy: { userId, archivedAt: null } },
        select: { definition: true } }),
    ]);
    if (!pair) return fail(res, 400, "Choose a USDC pair configured in Config");
    const checked = version && validateStrategyDefinition(version.definition);
    if (!checked?.ok)
      return fail(res, 400, "Choose one of your available strategy versions");
    const created = await prisma.paperTest.create({ data: {
      userId, name, pairSymbol, timeframe, strategyVersionId, strategyDefinition: JSON.parse(JSON.stringify(checked.definition)) as Prisma.InputJsonObject,
      assignedBudget, amountPerPosition, maxOpenPositions, cash: assignedBudget,
    }, include: openPositions });
    return res.status(201).json({ test: summary(created) });
  } catch {
    return fail(res, 500, "Could not read or create paper tests");
  }
}

export async function paperTestHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET" && req.method !== "PATCH") {
    res.setHeader("Allow", "GET, PATCH");
    return fail(res, 405, "Method not allowed");
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    const userId = await authenticatedUserId(req, res);
    if (!userId) return;
    const id = str(req.query.id);
    if (!uuid.test(id)) return fail(res, 404, "Paper test not found");
    if (req.method === "GET") {
      const found = await prisma.paperTest.findFirst({ where: { id, userId },
        include: { ...summaryRelations, positions: { orderBy: [{ openedAt: "desc" }, { id: "asc" }] } } });
      if (!found) return fail(res, 404, "Paper test not found");
      return res.status(200).json({ test: summary(found), positions: found.positions.map(position) });
    }
    const action = bodyRecord(req.body)?.action;
    if (action !== "activate" && action !== "deactivate" && action !== "archive")
      return fail(res, 400, "Unknown paper test action");
    const outcome = await prisma.$transaction(async tx => {
      // The worker takes the same lock before applying simulated fills.
      await tx.$queryRaw`SELECT id FROM paper_tests WHERE id = ${id}::uuid AND user_id = ${userId}::uuid FOR UPDATE`;
      const row = await tx.paperTest.findFirst({ where: { id, userId }, include: openPositions });
      if (!row) return { status: 404, message: "Paper test not found" } as const;
      if (row.status === "ARCHIVED") return action === "archive" ? { test: summary(row) } :
        { status: 409, message: "An archived paper test cannot be changed" } as const;
      if (action === "archive" && row.positions.length)
        return { status: 409, message: "Deactivate first and let all positions close before archiving" } as const;
      const status = action === "activate" ? "ACTIVE" : action === "archive" ? "ARCHIVED" :
        row.positions.length ? "EXIT_ONLY" : "INACTIVE";
      if (row.status === status) return { test: summary(row) };
      const now = new Date();
      return { test: summary(await tx.paperTest.update({ where: { id }, data: {
        status, ...(status === "ACTIVE" ? { activatedAt: now } : {}),
        ...(status === "ARCHIVED" ? { archivedAt: now } : {}),
      }, include: openPositions })) };
    });
    if ("status" in outcome && outcome.status) return fail(res, outcome.status, outcome.message);
    return res.status(200).json({ test: outcome.test });
  } catch {
    return fail(res, 500, "Could not read or update this paper test");
  }
}
