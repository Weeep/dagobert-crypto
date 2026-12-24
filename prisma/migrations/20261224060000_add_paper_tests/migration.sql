-- CreateEnum
CREATE TYPE "PaperTestStatus" AS ENUM ('DRAFT', 'ACTIVE', 'EXIT_ONLY', 'INACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "PaperPositionStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateTable
CREATE TABLE "paper_tests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "pair_symbol" TEXT NOT NULL,
    "assigned_budget" DECIMAL(38,18) NOT NULL,
    "amount_per_position" DECIMAL(38,18) NOT NULL,
    "max_open_positions" INTEGER NOT NULL,
    "strategy_version_id" UUID NOT NULL,
    "strategy_definition" JSONB NOT NULL,
    "timeframe" TEXT NOT NULL,
    "status" "PaperTestStatus" NOT NULL DEFAULT 'DRAFT',
    "cash" DECIMAL(38,18) NOT NULL,
    "fee_rate" DECIMAL(38,18) NOT NULL DEFAULT 0.001,
    "slippage_rate" DECIMAL(38,18) NOT NULL DEFAULT 0.001,
    "realized_pnl" DECIMAL(38,18) NOT NULL DEFAULT 0,
    "last_mark_price" DECIMAL(38,18),
    "last_candle_open_time" TIMESTAMPTZ(3),
    "worker_state" JSONB,
    "activated_at" TIMESTAMPTZ(3),
    "archived_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "paper_tests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paper_positions" (
    "id" UUID NOT NULL,
    "paper_test_id" UUID NOT NULL,
    "status" "PaperPositionStatus" NOT NULL DEFAULT 'OPEN',
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "quantity" DECIMAL(38,18) NOT NULL,
    "entry_price" DECIMAL(38,18) NOT NULL,
    "exit_price" DECIMAL(38,18),
    "pnl" DECIMAL(38,18),
    "entry_fee" DECIMAL(38,18) NOT NULL,
    "entry_notional" DECIMAL(38,18) NOT NULL,
    "exit_reason" TEXT,
    "exit_fee" DECIMAL(38,18),

    CONSTRAINT "paper_positions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "paper_tests_user_id_status_idx" ON "paper_tests"("user_id", "status");

-- CreateIndex
CREATE INDEX "paper_tests_status_pair_symbol_timeframe_idx" ON "paper_tests"("status", "pair_symbol", "timeframe");

-- CreateIndex
CREATE INDEX "paper_positions_paper_test_id_status_opened_at_idx" ON "paper_positions"("paper_test_id", "status", "opened_at");

-- AddForeignKey
ALTER TABLE "paper_tests" ADD CONSTRAINT "paper_tests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_tests" ADD CONSTRAINT "paper_tests_pair_symbol_fkey" FOREIGN KEY ("pair_symbol") REFERENCES "pairs"("symbol") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_tests" ADD CONSTRAINT "paper_tests_strategy_version_id_fkey" FOREIGN KEY ("strategy_version_id") REFERENCES "strategy_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_positions" ADD CONSTRAINT "paper_positions_paper_test_id_fkey" FOREIGN KEY ("paper_test_id") REFERENCES "paper_tests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
