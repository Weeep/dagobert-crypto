"use client";

import { BacktestButton } from "./BacktestDialog";
import Link from "next/link";
import { listStrategyPaperTests, strategyDisplayName, type StrategyPaperTest } from "./StrategyPaperTests";
import { useEffect, useState } from "react";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import type { StrategyCondition } from "@/src/modules/strategy/domain/StrategyDefinition";
import type { StrategyPerformanceDto } from "@/pages/api/strategies/performance";
import { StrategyApiClient } from "./StrategyApiClient";
import { RunningTrainingBadge, useRunningTraining } from "./RunningTraining";
import { conditionKind } from "./strategyRuleTree";

function indicators(condition: StrategyCondition): string[] {
  if ("all" in condition) return condition.all.flatMap(indicators);
  if ("any" in condition) return condition.any.flatMap(indicators);
  return [conditionKind(condition)];
}

function IndicatorLabels({ title, names }: { title: string; names: string[] }) {
  return (
    <div>
      <dt className="mb-1 text-xs font-semibold text-slate-400">{title}</dt>
      <dd className="flex flex-wrap gap-1">
        {names.length ? Array.from(new Set(names)).map((name) => (
          <span key={name} className="rounded-md bg-slate-800 px-2 py-1 text-xs text-slate-200">
            {name.replaceAll("_", " ")}
          </span>
        )) : <span className="text-sm text-slate-400">—</span>}
      </dd>
    </div>
  );
}

function StrategyCard({ strategy, stats, paperCount, trainingRunning }: {
  strategy: StrategyDto; stats?: StrategyPerformanceDto; paperCount: number; trainingRunning: boolean;
}) {
  const definition = strategy.versions.at(-1)?.definition;
  const template = definition?.dynamicBreakout ? "Dynamic breakout and retest (ATR)"
    : definition?.breakoutRetest ? "Fixed-price breakout and retest" : null;
  const name = strategyDisplayName(strategy.name);
  const href = `/strategies/${strategy.id}`;
  const button = "rounded-lg px-4 py-2 text-sm font-semibold transition hover:brightness-125 active:scale-95";

  return (
    <article className="flex w-[min(19rem,88%)] shrink-0 snap-start flex-col gap-4 rounded-2xl border border-slate-700 bg-slate-900 p-4 sm:w-auto">
      <header className="flex min-w-0 items-start justify-between gap-2">
        <h3 className="break-words"><Link href={href} className="text-lg font-bold text-cyan-300 hover:underline">{name}</Link></h3>
        <span className="shrink-0 font-mono text-xs text-slate-400">v{strategy.versions.at(-1)?.version ?? "—"}</span>
      </header>
      {template && <span className="self-start rounded-md bg-cyan-950 px-2 py-1 text-xs font-semibold text-cyan-200">{template}</span>}
      <dl className="space-y-3">
        <IndicatorLabels title="Entry" names={definition && !template ? indicators(definition.entry) : []} />
        <IndicatorLabels title="Exit" names={definition && !template ? indicators(definition.exit) : []} />
      </dl>
      <footer className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-slate-700 pt-3">
        <div className="flex gap-2 font-semibold tabular-nums">
          <Link href={`${href}#backtests`} className="text-emerald-400 hover:underline" aria-label={`${stats?.profitableRuns ?? 0} profitable backtests`}>+{stats?.profitableRuns ?? 0}</Link>
          <Link href={`${href}#backtests`} className="text-rose-400 hover:underline" aria-label={`${stats?.losingRuns ?? 0} losing backtests`}>-{stats?.losingRuns ?? 0}</Link>
          <Link href={`${href}#paper-tests`} aria-label={`${paperCount} paper tests`} className="whitespace-nowrap hover:underline">📄 {paperCount}</Link>
        </div>
        <div className="flex gap-2">
          <Link href={href} className={`${button} bg-slate-800`}>Details</Link>
          <BacktestButton strategy={strategy} />
          {trainingRunning && <RunningTrainingBadge />}
        </div>
      </footer>
    </article>
  );
}

export default function StrategyCards() {
  const runningTraining = useRunningTraining();
  const [data, setData] = useState<{ strategies: StrategyDto[]; performance: StrategyPerformanceDto[]; paperTests: StrategyPaperTest[] }>();
  const [sort, setSort] = useState<"created" | "profitability">("created");
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    const api = new StrategyApiClient();
    Promise.all([api.list(), api.performance(), listStrategyPaperTests()])
      .then(([strategies, performance, paperTests]) => {
        if (current) setData({ strategies, performance, paperTests });
      })
      .catch(() => {
        if (current) setError("Could not load strategies.");
      });
    return () => { current = false; };
  }, []);

  const strategies = data?.strategies.filter((strategy) => !strategy.archivedAt) ?? [];
  const statsById = new Map(data?.performance.map((stats) => [stats.strategyId, stats] as const));
  strategies.sort((a, b) => {
    const byCreated = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (sort === "created") return byCreated;
    return (statsById.get(b.id)?.profitableRuns ?? 0) - (statsById.get(a.id)?.profitableRuns ?? 0) || byCreated;
  });
  const paperCountByVersion = new Map<string, number>();
  for (const test of data?.paperTests ?? []) {
    paperCountByVersion.set(test.strategyVersionId, (paperCountByVersion.get(test.strategyVersionId) ?? 0) + 1);
  }


  return (
    <section className="min-w-0 text-slate-100">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold">Strategies</h2>
        <label className="flex items-center gap-2 text-sm">Sort by
          <select className="rounded-lg border border-slate-600 bg-slate-900 p-2" value={sort}
            onChange={(event) => setSort(event.target.value === "profitability" ? "profitability" : "created")}>
            <option value="created">Created</option>
            <option value="profitability">Profitability</option>
          </select>
        </label>
      </header>
      {error ? <p role="alert">{error}</p> : !data ? <p role="status">Loading strategies…</p>
        : strategies.length === 0 ? <p className="text-slate-400">No strategies to display.</p>
        : (
          <div className="flex snap-x snap-proximity gap-3 overflow-x-auto pb-3 sm:grid sm:grid-cols-2 sm:overflow-visible lg:grid-cols-3 2xl:grid-cols-4">
            {strategies.map((strategy) => (
              <StrategyCard key={strategy.id} strategy={strategy} stats={statsById.get(strategy.id)} trainingRunning={runningTraining.has(strategy.id)}
                paperCount={strategy.versions.reduce((count, version) => count + (paperCountByVersion.get(version.id) ?? 0), 0)} />
            ))}
          </div>
        )}
    </section>
  );
}
