import dotenv from "dotenv";
import { setTimeout as sleep } from "node:timers/promises";
import { processBacktestCandleUpdate } from "@/src/modules/market/backtest/updateMinuteCandles";

dotenv.config({ path: ".env.local" });
dotenv.config();

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--once")) throw new Error("Use --once or run continuously.");
  const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => controller.abort());
  }
  try {
    do {
      const worked = await processBacktestCandleUpdate(prisma, controller.signal);
      if (args.includes("--once")) break;
      if (!worked && !controller.signal.aborted)
        await sleep(3000, undefined, { signal: controller.signal }).catch(() => undefined);
    } while (!controller.signal.aborted);
  } finally { await prisma.$disconnect(); }
}

main().catch(() => {
  console.error("Backtest candle worker failed.");
  process.exitCode = 1;
});
