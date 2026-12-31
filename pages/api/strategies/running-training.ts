import type { NextApiRequest, NextApiResponse } from "next";
import { authenticatedUserId } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end();
  }
  const userId = await authenticatedUserId(req, res);
  if (!userId) return;
  const jobs = await prisma.strategyTrainingJob.findMany({
    where: { status: "RUNNING", strategy: { userId } },
    select: { strategyId: true },
  });
  return res.json({ strategyIds: jobs.map(job => job.strategyId) });
}
