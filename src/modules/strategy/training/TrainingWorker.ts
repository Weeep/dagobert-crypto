import Big from "big.js";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { Prisma, type StrategyTrainingJob } from "@prisma/client";
import { backtestMinuteData, postgresRepositories } from "@/src/shared/composition/serverUseCases";
import { prisma } from "@/src/shared/infrastructure/prisma/prisma";
import { MARKET_INTERVAL_MILLISECONDS } from "@/src/shared/domain/MarketInterval";
import { MINUTE_MS } from "@/src/modules/market/backtest/retention";
import type { MinutePrice } from "@/src/modules/market/backtest/MinutePrices";
import { runMinuteBacktest } from "@/src/modules/bot/domain/MinuteBacktestRunner";
import type { StrategyDefinitionV1 } from "../domain/StrategyDefinition";
import { candidateKey, CANDIDATES_PER_ROUND, DEFAULT_MUTATION_PARAMETERS, roundCandidates } from "./mutations";
import type { TrainingCandidates, TrainingScore, TrainingSettings, TrainingWinner } from "./types";

const MAX_CONCURRENT_BACKTESTS = 3;

const available = () => ({ OR: [{ status: "QUEUED" as const },
  { status: "RUNNING" as const, updatedAt: { lt: new Date(Date.now() - 300_000) } }] });
const asJson = (value: object) => value as Prisma.InputJsonValue;

const stronger = (a: TrainingScore, b: TrainingScore | null) => !b ||
  new Big(a.profit).gt(b.profit) || (new Big(a.profit).eq(b.profit) && a.trades >= b.trades);

export async function processTrainingJob(signal: AbortSignal) {
  const job = await prisma.strategyTrainingJob.findFirst({ where: available(), orderBy: { updatedAt: "asc" } });
  if (!job) return false;
  const lease = randomUUID();
  const claimed = await prisma.strategyTrainingJob.updateMany({
    where: { id: job.id, updatedAt: job.updatedAt, ...available() }, data: { status: "RUNNING", lease },
  });
  if (!claimed.count) return false;
  const owner = { id: job.id, lease, status: "RUNNING" as const };
  try {
    await train(job, owner, signal);
  } catch (error) {
    if (!signal.aborted) {
      const message = error instanceof Error ? error.message : "";
      console.error("Strategy training interrupted:", message || "unknown error");
      const known = message.startsWith("Could not generate ") ||
        message.startsWith("Missing strategy candles") || message.includes("missing 1-minute candles.");
      await prisma.strategyTrainingJob.updateMany({ where: owner,
        data: { status: "FAILED", lease: null, error: known ? message : "Training could not finish. Check candle coverage and mutation settings." } });
    }
  } finally {
    if (signal.aborted) await prisma.strategyTrainingJob.updateMany({ where: owner, data: { status: "QUEUED", lease: null } });
  }
  return true;
}

async function train(job: StrategyTrainingJob, owner: { id: string; lease: string; status: "RUNNING" },
  signal: AbortSignal) {
  const settings = job.settings as unknown as TrainingSettings;
  const from = new Date(settings.from);
  const to = new Date(settings.to);
  const interval = MARKET_INTERVAL_MILLISECONDS[settings.timeframe];
  const first = new Date(Math.ceil(+from / interval) * interval);
  const last = new Date(Math.floor((+to + 1 - interval) / interval) * interval);
  const warmup = new Date(+first - 1000 * interval);
  await backtestMinuteData.prepare(settings.symbol, settings.timeframe, warmup, last);
  const candles = await postgresRepositories.candleRepository.findRange(settings.symbol, settings.timeframe, warmup, last);
  const range = candles.filter(candle => candle.openTime >= first);
  if (!range.length || range.length !== (+last - +first) / interval + 1 ||
      range.some((candle, index) => +candle.openTime !== +first + index * interval))
    throw new Error("Missing strategy candles in the training range.");
  const source = () => backtestMinuteData.read(settings.symbol, from, to);
  const cache: MinutePrice[] | null = (+to - +from) / MINUTE_MS <= 200_000 ? [] : null;
  const heartbeat = async () => {
    signal.throwIfAborted();
    return Boolean((await prisma.strategyTrainingJob.updateMany({
      where: owner, data: { updatedAt: new Date() },
    })).count);
  };
  if (cache) {
    for await (const price of source()) {
      cache.push(price);
      if (cache.length % 2000 === 0 && !await heartbeat()) return;
    }
  }

  let best = job.best as TrainingWinner | null;
  let roundBest = job.roundBest as TrainingWinner | null;
  const history = job.history as TrainingScore[];
  const saved = job.candidates as TrainingCandidates | null;
  const tested = new Set(saved?.tested ?? []);
  const base = job.base as unknown as StrategyDefinitionV1;
  tested.add(candidateKey(base));
  if (best) tested.add(candidateKey(best.definition));
  for (let round = job.completedRounds; round < job.rounds; round++) {
    const parent = best?.definition ?? base;
    const start = round === job.completedRounds ? job.completedTrials : 0;
    const checkpoint = round === job.completedRounds ? saved?.current : undefined;
    // Older jobs did not store their candidate list. Finish their partial
    // round using the original generator and the pre-edit steps.
    const variants = checkpoint ?? (start > 0
      ? roundCandidates(parent, saved?.legacySteps ?? settings.steps, job.seed, round)
      : roundCandidates(parent, settings.steps, job.seed, round, {
        mutationParameters: settings.mutationParameters ?? DEFAULT_MUTATION_PARAMETERS, tested,
      }));
    if (!checkpoint && !(await prisma.strategyTrainingJob.updateMany({ where: owner,
      data: { candidates: asJson({ tested: Array.from(tested), current: variants } satisfies TrainingCandidates) },
    })).count) return;
    for (let offset = start; offset < variants.length; offset += MAX_CONCURRENT_BACKTESTS) {
      if (!await heartbeat()) return;

      let cancelled = false;
      let controlCheck: Promise<void> | undefined;
      const checkBatchControl = () => controlCheck ??= heartbeat()
        .then(active => { if (!active) cancelled = true; })
        .finally(() => { controlCheck = undefined; });

      const batch = variants.slice(offset, offset + MAX_CONCURRENT_BACKTESTS);
      const pending = batch.map(definition => scoreCandidate(definition, checkBatchControl, () => cancelled)
        .then(score => ({ ok: true as const, score }), error => ({ ok: false as const, error })));
      try {
        // Commit in generation order so the saved checkpoint stays contiguous
        // and ties are resolved independently of completion order.
        for (let index = 0; index < pending.length; index++) {
          const outcome = await pending[index];
          if (cancelled) return;
          if (!outcome.ok) throw outcome.error;
          if (!outcome.score) return;
          const score = outcome.score;
          const trial = offset + index;
          if (stronger(score, roundBest)) roundBest = score;
          const roundDone = trial + 1 === CANDIDATES_PER_ROUND;
          if (roundDone) {
            const { profit, trades } = roundBest!;
            history.push({ profit, trades });
            variants.forEach(variant => tested.add(candidateKey(variant)));
            if (stronger(roundBest!, best)) best = roundBest;
          }
          const complete = roundDone && round + 1 === job.rounds;
          if (!(await prisma.strategyTrainingJob.updateMany({ where: owner, data: {
            completedTrials: roundDone ? 0 : trial + 1,
            ...(roundDone ? { completedRounds: round + 1, history: asJson(history), best: asJson(best!),
              roundBest: Prisma.DbNull, candidates: asJson({ tested: Array.from(tested) } satisfies TrainingCandidates) } : { roundBest: asJson(roundBest!) }),
            ...(complete ? { status: "COMPLETE", lease: null } : {}),
          } })).count) return;
          if (roundDone) roundBest = null;
        }
      } finally {
        cancelled = true;
        await Promise.all(pending);
      }
    }
  }

  async function scoreCandidate(definition: StrategyDefinitionV1, checkControl: () => Promise<void>,
    cancelled: () => boolean): Promise<TrainingWinner | null> {
    const prices = async function* () {
      let processed = 0;
      for await (const minute of cache ?? source()) {
        if (++processed % 1000 === 0) {
          await setImmediate();
          await checkControl();
        }
        if (cancelled()) return;
        yield minute;
      }
    };
    const result = await runMinuteBacktest({
      definition, candles, backtestFrom: from, backtestTo: to, execution: settings.execution,
      includeFullTimeline: false, maxOpenPositions: settings.maxOpenPositions,
    }, prices());
    if (cancelled()) return null;
    return { definition, trades: result.portfolio.closedPositions.length,
      profit: new Big(result.snapshots.at(-1)!.portfolio.totalEquity).minus(settings.execution.assignedBudget).toFixed() };
  }
}
