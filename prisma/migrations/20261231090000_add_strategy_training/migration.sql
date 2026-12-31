-- CreateEnum
CREATE TYPE "StrategyTrainingStatus" AS ENUM ('QUEUED', 'RUNNING', 'PAUSED', 'STOPPED', 'COMPLETE', 'FAILED');

-- CreateTable
CREATE TABLE "strategy_training_jobs" (
    "id" UUID NOT NULL,
    "strategy_id" UUID NOT NULL,
    "status" "StrategyTrainingStatus" NOT NULL DEFAULT 'QUEUED',
    "settings" JSONB NOT NULL,
    "base" JSONB NOT NULL,
    "seed" INTEGER NOT NULL,
    "rounds" INTEGER NOT NULL,
    "completed_rounds" INTEGER NOT NULL DEFAULT 0,
    "completed_trials" INTEGER NOT NULL DEFAULT 0,
    "history" JSONB NOT NULL DEFAULT '[]',
    "round_best" JSONB,
    "best" JSONB,
    "error" TEXT,
    "lease" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "strategy_training_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "strategy_training_jobs_strategy_id_created_at_idx" ON "strategy_training_jobs"("strategy_id", "created_at");

-- CreateIndex
CREATE INDEX "strategy_training_jobs_status_updated_at_idx" ON "strategy_training_jobs"("status", "updated_at");

-- AddForeignKey
ALTER TABLE "strategy_training_jobs" ADD CONSTRAINT "strategy_training_jobs_strategy_id_fkey" FOREIGN KEY ("strategy_id") REFERENCES "strategies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "strategy_training_one_active_idx" ON "strategy_training_jobs" ("strategy_id")
WHERE "status" IN ('QUEUED', 'RUNNING', 'PAUSED');
