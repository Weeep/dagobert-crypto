"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { BacktestAnatomyStrategy } from "@/pages/api/backtests";

import { RunList, StrategyJsonDialog, type VisibleStrategy } from "./BacktestRuns";

export default function BacktestAnalysisPage() {
  const router = useRouter();
  const [strategies, setStrategies] = useState<BacktestAnatomyStrategy[]>([]);
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [visibleStrategy, setVisibleStrategy] = useState<VisibleStrategy | null>(null);
  useEffect(() => { fetch("/api/backtests").then(async (response) => {
    if (response.status === 401) { router.push("/login"); return null; }
    const body = await response.json(); if (!response.ok) throw new Error(body.error?.message ?? "Could not load backtests");
    return body as { strategies: BacktestAnatomyStrategy[] };
  }).then((body) => body && setStrategies(body.strategies))
    .catch((reason) => setError(reason instanceof Error ? reason.message : "Could not load backtests"))
    .finally(() => setLoading(false)); }, [router]);

  return <main className="min-h-screen bg-slate-950 p-4 text-slate-100 md:p-8">
    <div className="mx-auto max-w-7xl">
      <a href="/" className="text-sm font-semibold text-cyan-400 hover:text-cyan-300">← Back to Dagobert</a>
      <div className="mt-5"><p className="text-xs font-semibold uppercase tracking-[0.3em] text-emerald-400">Historical execution</p>
        <h1 className="mt-1 text-3xl font-bold">Backtest analysis</h1>
        <p className="mt-2 text-sm text-slate-400">Every historical run, grouped by strategy. Open a run to inspect linked entries, exits and realized profit.</p></div>
      {loading && <p className="mt-8 text-slate-400">Loading backtest history…</p>}
      {error && <p role="alert" className="mt-8 rounded-xl border border-rose-700 bg-rose-950/50 p-4 text-rose-100">{error}</p>}
      {!loading && !error && strategies.length === 0 && <p className="mt-8 rounded-xl border border-slate-700 bg-slate-900 p-6 text-slate-400">No backtests have been run yet.</p>}
      <div className="mt-8 space-y-5">{strategies.map((strategy) => <section key={strategy.id} className="overflow-hidden rounded-2xl border border-emerald-900/70 bg-slate-900">
        <div className="border-b border-slate-700 px-5 py-4"><h2 className="text-xl font-bold text-emerald-300">{strategy.name}</h2>
          <p className="mt-1 text-xs text-slate-500">{strategy.versions.length} version{strategy.versions.length === 1 ? "" : "s"} · {strategy.versions.reduce((count, version) => count + version.runs.length, 0)} runs</p></div>
        <div>{strategy.versions.map((version) => <div key={version.version ?? "unknown"} className="border-b border-slate-700 last:border-b-0">
          <div className="flex items-center justify-between bg-slate-950/40 px-5 py-3"><h3 className="font-semibold text-cyan-200">Version {version.version ?? "unknown"}</h3>
            <button type="button" className="text-sm font-semibold text-cyan-400 hover:text-cyan-300" onClick={() => setVisibleStrategy({ name: strategy.name, version })}>View strategy JSON</button></div>
          <RunList runs={version.runs.map((run) => ({ run, version }))} /></div>)}</div>
      </section>)}</div>
      <StrategyJsonDialog visibleStrategy={visibleStrategy} close={() => setVisibleStrategy(null)} />
    </div>
  </main>;
}
