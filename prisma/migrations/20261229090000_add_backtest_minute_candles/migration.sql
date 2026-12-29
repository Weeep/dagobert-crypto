-- CreateEnum
CREATE TYPE "BacktestCandleUpdateStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETE', 'INCOMPLETE', 'FAILED');

-- AlterTable
ALTER TABLE "pairs" ADD COLUMN     "marked_for_backtest" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "backtest_minute_candles" (
    "pair_symbol" TEXT NOT NULL,
    "open_time" TIMESTAMPTZ(3) NOT NULL,
    "open" DECIMAL(38,18) NOT NULL,
    "high" DECIMAL(38,18) NOT NULL,
    "low" DECIMAL(38,18) NOT NULL,
    "close" DECIMAL(38,18) NOT NULL,
    "volume" DECIMAL(38,18) NOT NULL,
    "quote_volume" DECIMAL(38,18) NOT NULL,
    "trades" INTEGER NOT NULL,

    CONSTRAINT "backtest_minute_candles_pkey" PRIMARY KEY ("pair_symbol","open_time")
);

-- CreateTable
CREATE TABLE "backtest_candle_updates" (
    "pair_symbol" TEXT NOT NULL,
    "status" "BacktestCandleUpdateStatus" NOT NULL,
    "target_from" TIMESTAMPTZ(3) NOT NULL,
    "target_to" TIMESTAMPTZ(3) NOT NULL,
    "covered_from" TIMESTAMPTZ(3),
    "covered_to" TIMESTAMPTZ(3),
    "present" INTEGER NOT NULL DEFAULT 0,
    "scanned" INTEGER NOT NULL DEFAULT 0,
    "deleted" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "lease" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "backtest_candle_updates_pkey" PRIMARY KEY ("pair_symbol")
);

-- CreateIndex
CREATE INDEX "backtest_candle_updates_status_updated_at_idx" ON "backtest_candle_updates"("status", "updated_at");

-- AddForeignKey
ALTER TABLE "backtest_minute_candles" ADD CONSTRAINT "backtest_minute_candles_pair_symbol_fkey" FOREIGN KEY ("pair_symbol") REFERENCES "pairs"("symbol") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "backtest_candle_updates" ADD CONSTRAINT "backtest_candle_updates_pair_symbol_fkey" FOREIGN KEY ("pair_symbol") REFERENCES "pairs"("symbol") ON DELETE CASCADE ON UPDATE CASCADE;
