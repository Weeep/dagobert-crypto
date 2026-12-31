"use client";

import { useEffect, useState } from "react";

export function useRunningTraining() {
  const [strategyIds, setStrategyIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch("/api/strategies/running-training", { signal: controller.signal, cache: "no-store" });
        if (response.ok) {
          const { strategyIds } = await response.json() as { strategyIds: string[] };
          if (!controller.signal.aborted) setStrategyIds(new Set(strategyIds));
        }
      } catch {
        // Retry on the next poll if the request fails.
      }
      if (!controller.signal.aborted) timeout = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timeout); };
  }, []);

  return strategyIds;
}

export function RunningTrainingBadge() {
  return <span role="img" aria-label="Training running" title="Training running" className="self-center text-lg">🏃</span>;
}
