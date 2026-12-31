import type { BacktestExecutionConfig } from "@/src/modules/bot/domain/BacktestPortfolio";
import type { MarketInterval } from "@/src/shared/domain/MarketInterval";
import type { StrategyDefinitionV1 } from "../domain/StrategyDefinition";

export type TrainingSettings = {
  strategyVersion: number;
  symbol: string;
  timeframe: MarketInterval;
  from: string;
  to: string;
  maxOpenPositions: number;
  execution: BacktestExecutionConfig;
  steps: Record<string, number>;
};

export type TrainingScore = { profit: string; trades: number };
export type TrainingWinner = TrainingScore & { definition: StrategyDefinitionV1 };
export type TrainingJobView = {
  id: string;
  settings: TrainingSettings;
  status: "QUEUED" | "RUNNING" | "PAUSED" | "STOPPED" | "COMPLETE" | "FAILED";
  rounds: number;
  completedRounds: number;
  completedTrials: number;
  history: TrainingScore[];
  best: TrainingWinner | null;
  error: string | null;
};
