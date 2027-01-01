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
  mutationParameters?: number;
};

export type TrainingCandidates = {
  tested: string[];
  current?: StrategyDefinitionV1[];
  legacySteps?: Record<string, number>;
};

export type TrainingScore = { profit: string; trades: number };
export type TrainingWinner = TrainingScore & { definition: StrategyDefinitionV1 };
export type TrainingJobView = {
  id: string;
  settings: TrainingSettings;
  base: StrategyDefinitionV1;
  status: "QUEUED" | "RUNNING" | "PAUSED" | "STOPPED" | "COMPLETE" | "FAILED";
  rounds: number;
  completedRounds: number;
  completedTrials: number;
  trialProgress: number | null;
  freshFallbackRound: number | null;
  history: TrainingScore[];
  best: TrainingWinner | null;
  error: string | null;
};
