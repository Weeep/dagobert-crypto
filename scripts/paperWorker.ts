import dotenv from "dotenv";
import { setTimeout as sleep } from "node:timers/promises";
import { PrismaPaperWorker } from "@/src/modules/paper/infrastructure/PrismaPaperWorker";

dotenv.config({ path: ".env.local" });
dotenv.config();

async function main() {
  const given = process.argv.slice(2);
  if (given.some(arg => arg !== "--once")) throw new Error("Usage: npm run paper:worker -- [--once]");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const { prisma } = await import("@/src/shared/infrastructure/prisma/prisma");
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => controller.abort());
  const worker = new PrismaPaperWorker(prisma, undefined, event => {
    process.stdout.write(JSON.stringify({ component: "paper-worker", at: new Date().toISOString(), ...event }) + "\n");
  });
  const once = given.includes("--once");
  try {
    do {
      const count = await worker.runOnce();
      if (once) {
        process.stdout.write(JSON.stringify({ component: "paper-worker", checked: count }) + "\n");
        break;
      }
      await sleep(60_000 - (Date.now() % 60_000) + 1_000, undefined, { signal: controller.signal }).catch(error => {
        if (!controller.signal.aborted) throw error;
      });
    } while (!controller.signal.aborted);
  } finally { await prisma.$disconnect(); }
}

if (require.main === module) main().catch(error => {
  // Avoid logging Prisma connection strings or configuration values.
  const reason = error instanceof Error && (error.message.startsWith("Usage:") || error.message === "DATABASE_URL is required")
    ? error.message : "Worker startup or database operation failed";
  process.stderr.write(JSON.stringify({ component: "paper-worker", error: reason }) + "\n");
  process.exitCode = 1;
});
