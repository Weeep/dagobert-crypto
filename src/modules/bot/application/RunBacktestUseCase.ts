import { runMinuteBacktest } from "../domain/MinuteBacktestRunner";
import type { ReadMinutePrices } from "@/src/modules/market/backtest/MinutePrices";
import type { PrepareSignalCandles } from "@/src/modules/market/backtest/prepareSignalCandles";
import { dynamicWarmup } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import { MARKET_INTERVAL_MILLISECONDS, type CandleRepository } from "@/src/modules/market";
import { requiredCandles, validateStrategyDefinition, type ClosedCandleHistoryRepository,
  type StrategyRepository } from "@/src/modules/strategy";
import type { BotRepository } from "../domain/BotRepository";
import type { BacktestRunPersistenceRepository } from "../domain/BacktestRunPersistenceRepository";
import { calculateBacktestMetrics } from "../domain/BacktestMetrics";
import { runHistoricalBacktestAsync } from "../domain/HistoricalBacktestRunner";
import type { StartBotUseCase } from "./StartBotUseCase";
import type { HistoricalBacktestProgress } from "../domain/HistoricalBacktestRunner";

export class RunBacktestUseCase {
  constructor(private readonly bots: BotRepository, private readonly strategies: StrategyRepository,
    private readonly candles: CandleRepository & ClosedCandleHistoryRepository,
    private readonly start: StartBotUseCase, private readonly persistence: BacktestRunPersistenceRepository,
    private readonly minuteData?: { read: ReadMinutePrices; prepare: PrepareSignalCandles }) {}

  async execute(userId: string, botId: string, range: { from: Date; to: Date },
    onProgress?: (progress: HistoricalBacktestProgress) => void, includeFullTimeline = false) {
    const bot = await this.bots.findById(botId);
    if (!bot || bot.userId !== userId) return { ok: false as const, error: "Bot not found", status: 404, result: null };
    if (bot.mode !== "BACKTEST") return { ok: false as const, error: "Bot is not in backtest mode", status: 409, result: null };
    if (!this.validDate(range.from) || !this.validDate(range.to) || range.from >= range.to)
      return { ok: false as const, error: "A valid ascending backtest range is required", status: 400, result: null };
    const version = await this.strategies.findVersionById(bot.strategyVersionId);
    if (!version) return { ok: false as const, error: "Strategy version not found", status: 409, result: null };
    const validated = validateStrategyDefinition(version.definition, version.schemaVersion);
    if (!validated.ok) return { ok: false as const, error: "Strategy version is invalid", status: 409, result: null };
    const lookback = validated.definition.dynamicBreakout
      ? dynamicWarmup(validated.definition.dynamicBreakout) + 1
      : Math.max(requiredCandles(validated.definition.entry), requiredCandles(validated.definition.exit));
    const interval = MARKET_INTERVAL_MILLISECONDS[bot.timeframe];
    const totalSlots = Math.floor((range.to.getTime() - range.from.getTime()) / interval) + 1;
    await this.minuteData?.prepare(bot.pairSymbol, bot.timeframe,
      new Date(+range.from - interval * lookback), range.to);
    const rangeCandles = [] as Awaited<ReturnType<CandleRepository["findRange"]>>;
    const chunkSlots = 500;
    onProgress?.({ phase: "LOADING", processedCandles: 0, totalCandles: totalSlots,
      loadedCandles: 0, percent: 0, decisions: { HOLD: 0, BUY: 0, SELL: 0 } });
    for (let offset = 0; offset < totalSlots; offset += chunkSlots) {
      const endOffset = Math.min(offset + chunkSlots - 1, totalSlots - 1);
      const chunk = await this.candles.findRange(bot.pairSymbol, bot.timeframe,
        new Date(range.from.getTime() + offset * interval),
        new Date(Math.min(range.to.getTime(), range.from.getTime() + endOffset * interval)));
      rangeCandles.push(...chunk);
      const processed = endOffset + 1;
      onProgress?.({ phase: "LOADING", processedCandles: processed, totalCandles: totalSlots,
        loadedCandles: rangeCandles.length, percent: Math.round((processed / totalSlots) * 100),
        decisions: { HOLD: 0, BUY: 0, SELL: 0 } });
    }
    const warmup = await this.candles.findClosedHistoryEndingAt(bot.pairSymbol, bot.timeframe, range.from, lookback);
    if (rangeCandles.length === 0)
      return { ok: false as const, error: "No closed candles exist in the selected range", status: 422, result: null };
    const evaluated = rangeCandles.filter((candle) => candle.openTime >= range.from && candle.openTime <= range.to);
    if (evaluated.some((candle, index) => index > 0 &&
      candle.openTime.getTime() !== evaluated[index - 1].openTime.getTime() + interval))
      return { ok: false as const, error: "Selected candle range contains a gap", status: 422, result: null };
    const history = Array.from(new Map([...warmup, ...rangeCandles].map((candle) => [candle.id, candle])).values())
      .sort((left, right) => left.openTime.getTime() - right.openTime.getTime());
    const execution = { assignedBudget: bot.assignedBudget, amountPerPosition: bot.amountPerPosition,
      feeRate: bot.feeRate, slippageRate: bot.slippageRate };
    const runnerInput = { definition: validated.definition, candles: history,
      backtestFrom: range.from, backtestTo: range.to, execution, onProgress, includeFullTimeline };
    const runner = this.minuteData ? await runMinuteBacktest(runnerInput,
      this.minuteData.read(bot.pairSymbol, range.from, range.to)) : await runHistoricalBacktestAsync(runnerInput);
    const decisionCounts = runner.actionCounts;
    const metrics = calculateBacktestMetrics(runner, evaluated, execution);
    const started = await this.start.execute(botId, range);
    if (!started.ok) return { ok: false as const, error: started.error, status: 409, result: null };
    try { await this.persistence.persistCompleted(started.run.id, runner, (percent, currentOperation) =>
      onProgress?.({ phase: "SAVING", processedCandles: evaluated.length, totalCandles: evaluated.length,
        percent, currentOperation, decisions: decisionCounts })); }
    catch (error) {
      await this.persistence.markFailed(started.run.id, backtestFailureMessage(error)).catch(() => undefined);
      throw error;
    }
    return { ok: true as const, error: "", status: 200,
      result: { runId: started.run.id, metrics,
        includeFullTimeline,
        decisions: runner.decisions, fills: runner.fills } };
  }

  private validDate(value: Date) { return value instanceof Date && Number.isFinite(value.getTime()); }
}

export function backtestFailureMessage(error: unknown) {
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
  if (code === "P2022") return "The database schema is out of date. Apply the pending migrations and retry.";
  if (code === "P2002") return "A backtest result already exists for one of the generated records. Retry the backtest.";
  if (code === "P2003") return "A related market-data record is missing. Check candle data and retry.";
  if (code === "P2024") return "The database was too busy to complete the backtest. Please retry shortly.";
  if (code === "P2028") return "Saving the backtest exceeded the database transaction time limit. Retry the run; if it repeats, reduce the date range and contact support with the run ID.";
  if (error instanceof Error && (error.message.includes("missing 1-minute candles") ||
      error.message === "No 1-minute prices available for the backtest.")) return error.message;
  if (error instanceof Error && ["backtest run was not found", "run is not a backtest",
    "backtest run is not running", "backtest run already contains incomplete trading records",
    "backtest allocation does not match runner initial cash"].includes(error.message)) return error.message;
  return "The backtest was calculated, but its results could not be saved. Please retry or contact support with the run ID.";
}
