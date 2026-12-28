import type { NextApiRequest, NextApiResponse } from "next";
import { Prisma } from "@prisma/client";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: { message: "Method not allowed" } });
  }
  const userId = await authenticatedUserId(req, res);
  if (!userId) return;
  const strategyId = req.query.id;
  const versionId = bodyRecord(req.body)?.versionId;
  if (typeof strategyId !== "string" || typeof versionId !== "string" ||
      ![strategyId, versionId].every((id) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)))
    return res.status(400).json({ error: { message: "Invalid strategy version." } });
  try {
    const result = await prisma.$transaction(async (tx) => {
      const version = await tx.strategyVersion.findFirst({
        where: { id: versionId, strategyId, strategy: { userId } },
      });
      if (!version) return null;
      const candidates = await tx.paperTest.findMany({
        where: { userId, archivedAt: null, strategyVersion: { strategyId, version: { lt: version.version } } },
        select: { id: true }, orderBy: { id: "asc" },
      });
      let updated = 0, queued = 0;
      for (const { id } of candidates) {
        await tx.$queryRaw`SELECT id FROM paper_tests WHERE id = ${id}::uuid FOR UPDATE`;
        const test = await tx.paperTest.findFirst({
          where: { id, userId, archivedAt: null, strategyVersion: { strategyId, version: { lt: version.version } } },
          include: { positions: { where: { status: "OPEN" }, select: { id: true }, take: 1 } },
        });
        if (!test) continue;
        const state = bodyRecord(test.workerState) ?? {};
        if (typeof state.pendingStrategyVersionNumber === "number" && state.pendingStrategyVersionNumber > version.version) continue;
        if (test.positions.length) {
          await tx.paperTest.update({ where: { id }, data: {
            workerState: { ...state, pendingStrategyVersionId: version.id,
              pendingStrategyVersionNumber: version.version } as Prisma.InputJsonObject,
          } });
          queued++;
        } else {
          await tx.paperTest.update({ where: { id }, data: {
            strategyVersionId: version.id, strategyDefinition: version.definition as Prisma.InputJsonValue,
            workerState: Prisma.DbNull, lastCandleOpenTime: null,
            ...(test.status === "ACTIVE" ? { activatedAt: new Date() } : {}),
          } });
          updated++;
        }
      }
      return { updated, queued };
    });
    if (!result) return res.status(404).json({ error: { message: "Strategy version not found." } });
    return res.status(200).json(result);
  } catch {
    return res.status(500).json({ error: { message: "Could not update the paper tests." } });
  }
}
