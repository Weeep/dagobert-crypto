import dotenv from "dotenv";
import { setTimeout as sleep } from "node:timers/promises";

dotenv.config({ path: ".env.local" });
dotenv.config();

async function main() {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => controller.abort());
  }
  const { processTrainingJob } = await import("@/src/modules/strategy/training/TrainingWorker");
  const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
  try {
    do {
      const processed = await processTrainingJob(controller.signal);
      if (process.argv.includes("--once")) break;
      if (!processed && !controller.signal.aborted)
        await sleep(3000, undefined, { signal: controller.signal }).catch(() => undefined);
    } while (!controller.signal.aborted);
  } finally { await prisma.$disconnect(); }
}

main().catch(() => {
  console.error("Strategy training worker failed.");
  process.exitCode = 1;
});
