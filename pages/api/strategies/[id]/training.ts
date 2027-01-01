import { randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { NextApiRequest, NextApiResponse } from "next";
import { workbenchExecution } from "@/src/modules/bot/application/BacktestWorkbench";
import { authenticatedUserId, bodyRecord } from "@/src/modules/bot/infrastructure/http/botApiHelpers";
import { validateMinuteCoverage } from "@/src/modules/market/backtest/validateMinuteCoverage";
import { outsideBacktestRetention, RETENTION_ERROR } from "@/src/modules/market/backtest/retention";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "@/src/modules/strategy/domain/StrategyDefinition";
import { DEFAULT_MUTATION_PARAMETERS, MAX_TRAINING_ROUNDS, roundCandidates,
  trainingParameters, validMutationParameters, validMutationSteps } from "@/src/modules/strategy/training/mutations";
import type { TrainingCandidates, TrainingSettings } from "@/src/modules/strategy/training/types";
import { isMarketInterval } from "@/src/shared/domain/MarketInterval";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";

function mutationSettings(base: StrategyDefinitionV1, steps: unknown, mutationParameters: unknown) {
  const validSteps = validMutationSteps(base, steps);
  if (!validSteps || !validMutationParameters(mutationParameters) ||
      mutationParameters > trainingParameters(base).length) return null;
  return { steps: validSteps, mutationParameters };
}

const select = { id: true, status: true, settings: true, base: true, rounds: true, completedRounds: true,
  completedTrials: true, trialProgress: true, freshFallbackRound: true, history: true, best: true, error: true } as const;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  const userId = await authenticatedUserId(req, res);
  if (!userId) return;
  const id = req.query.id;
  const fail = (status: number, message: string) => res.status(status).json({ error: { message } });
  if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    return fail(404, "Strategy not found.");
  try {
    const strategy = await prisma.strategy.findFirst({ where: { id, userId },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } } });
    if (!strategy) return fail(404, "Strategy not found.");
    if (req.method === "GET") {
      const job = await prisma.strategyTrainingJob.findFirst({
        where: { strategyId: id }, orderBy: { createdAt: "desc" }, select,
      });
      return res.status(200).json({ job });
    }
    const body = bodyRecord(req.body);
    if (req.method === "PATCH") {
      const action = body?.action;
      const jobId = body?.jobId;
      if (typeof jobId !== "string" || !["pause", "resume", "stop"].includes(String(action)))
        return fail(400, "Invalid training action.");
      const statuses = action === "pause" ? ["QUEUED", "RUNNING"] as const :
        action === "resume" ? ["PAUSED"] as const : ["QUEUED", "RUNNING", "PAUSED"] as const;
      const status = action === "pause" ? "PAUSED" : action === "resume" ? "QUEUED" : "STOPPED";
      let updates: Prisma.StrategyTrainingJobUpdateManyMutationInput = { status, lease: null };
      if (action === "resume" && body?.mutation) {
        const paused = await prisma.strategyTrainingJob.findFirst({ where: { id: jobId, strategyId: id, status: "PAUSED" } });
        if (!paused) return fail(409, "Training state changed. Refresh and retry.");
        const settings = paused.settings as unknown as TrainingSettings;
        const changes = bodyRecord(body.mutation);
        const mutation = mutationSettings(paused.base as unknown as StrategyDefinitionV1, changes?.steps, changes?.mutationParameters);
        if (!mutation) return fail(400, "Choose valid mutation steps and a maximum number of mutation parameters.");
        const candidates = paused.candidates as TrainingCandidates | null;
        updates = { ...updates, settings: { ...settings, ...mutation } as Prisma.InputJsonValue };
        if (paused.completedTrials && !candidates?.current && !candidates?.legacySteps) {
          updates.candidates = { tested: [], legacySteps: settings.steps } satisfies TrainingCandidates;
        }
      }
      const changed = await prisma.strategyTrainingJob.updateMany({
        where: { id: jobId, strategyId: id, status: { in: [...statuses] } }, data: updates,
      });
      if (!changed.count) return fail(409, "Training state changed. Refresh and retry.");
      return res.status(200).json({ job: await prisma.strategyTrainingJob.findFirst({ where: { id: jobId, strategyId: id }, select }) });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST, PATCH");
      return fail(405, "Method not allowed.");
    }
    if (body?.strategyVersionId !== undefined && body.strategyVersionId !== strategy.versions[0]?.id)
      return fail(409, "The strategy version changed. Reload the page to load its mutation fields.");
    const definition = validateStrategyDefinition(strategy.versions[0]?.definition);
    if (strategy.archivedAt || !definition.ok) return fail(409, "Choose an active strategy with a valid saved version.");
    const { symbol, timeframe, rounds, from, to, maxOpenPositions, steps, mutationParameters } = body ?? {};
    if (typeof symbol !== "string" || typeof timeframe !== "string" || !isMarketInterval(timeframe) ||
      typeof from !== "string" || typeof to !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1 || rounds > MAX_TRAINING_ROUNDS ||
      typeof maxOpenPositions !== "number" || !Number.isSafeInteger(maxOpenPositions) ||
      maxOpenPositions < 1 || maxOpenPositions > 2_147_483_647)
      return fail(400, "Choose a pair, timeframe, date range, round count and position limit.");
    const start = new Date(`${from}T00:00:00.000Z`);
    const end = new Date(`${to}T23:59:59.999Z`);
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || start > end ||
        start.toISOString().slice(0, 10) !== from || end.toISOString().slice(0, 10) !== to)
      return fail(400, "Invalid date range.");
    if (outsideBacktestRetention(start)) return fail(422, RETENTION_ERROR);
    const mutation = mutationSettings(definition.definition, steps,
      mutationParameters ?? Math.min(DEFAULT_MUTATION_PARAMETERS, trainingParameters(definition.definition).length));
    if (!mutation) return fail(400, "Choose valid mutation steps and a maximum number of mutation parameters.");
    const seed = randomInt(2 ** 31);
    let execution;
    try {
      execution = workbenchExecution(body?.balance, body?.perTrade);
      roundCandidates(definition.definition, mutation.steps, seed, 0, mutation);
    } catch (error) { return fail(400, error instanceof Error ? error.message : "Invalid training settings."); }
    const coverage = (await validateMinuteCoverage([symbol], start, end)).get(symbol);
    if (!coverage?.valid) return fail(422, coverage?.message ?? "Missing minute candle coverage.");
    const settings: TrainingSettings = { strategyVersion: strategy.versions[0].version, symbol, timeframe, from: start.toISOString(), to: end.toISOString(),
      maxOpenPositions, execution, ...mutation };
    const job = await prisma.strategyTrainingJob.create({ data: {
      strategyId: id, rounds, seed, settings: settings as Prisma.InputJsonValue,
      base: definition.definition as Prisma.InputJsonValue,
    }, select });
    return res.status(201).json({ job });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
      return fail(409, "This strategy already has an active or paused training run.");
    return fail(500, "Training request failed.");
  }
}
