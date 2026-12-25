"use client";

import { useEffect, useState } from "react";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import type { StrategyCondition } from "@/src/modules/strategy/domain/StrategyDefinition";
import type { StrategyPerformanceDto } from "@/pages/api/strategies/performance";
import { StrategyApiClient } from "./StrategyApiClient";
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

function StrategyCard({ strategy, stats }: { strategy: StrategyDto; stats?: StrategyPerformanceDto }) {
  const definition = strategy.versions.at(-1)?.definition;
  const template = definition?.dynamicBreakout ? "Dynamic breakout and retest (ATR)"
    : definition?.breakoutRetest ? "Fixed-price breakout and retest" : null;
  const name = strategy.name.split(/\s*·\s*workbench\b/i, 1)[0].trim();
  const button = "rounded-lg px-4 py-2 text-sm font-semibold transition hover:brightness-125 active:scale-95";

  return (
    <article className="flex w-[min(19rem,88%)] shrink-0 snap-start flex-col gap-4 rounded-2xl border border-slate-700 bg-slate-900 p-4 sm:w-auto">
      <header className="min-w-0">
        <h3 className="break-words text-lg font-bold">{name}</h3>
        <p className="mt-1 break-all font-mono text-xs text-slate-400">{strategy.id}</p>
      </header>
      {template && <span className="self-start rounded-md bg-cyan-950 px-2 py-1 text-xs font-semibold text-cyan-200">{template}</span>}
      <dl className="space-y-3">
        <IndicatorLabels title="Entry" names={definition && !template ? indicators(definition.entry) : []} />
        <IndicatorLabels title="Exit" names={definition && !template ? indicators(definition.exit) : []} />
      </dl>
      <footer className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-slate-700 pt-3">
        <div className="flex gap-2 font-semibold tabular-nums">
          <span className="text-emerald-400" aria-label={`${stats?.profitableRuns ?? 0} profitable backtests`}>+{stats?.profitableRuns ?? 0}</span>
          <span className="text-rose-400" aria-label={`${stats?.losingRuns ?? 0} losing backtests`}>-{stats?.losingRuns ?? 0}</span>
        </div>
        <div className="flex gap-2">
          <button type="button" className={`${button} bg-slate-800`}>Details</button>
          <button type="button" className={`${button} bg-cyan-700`}>Run</button>
        </div>
      </footer>
    </article>
  );
}

export default function StrategyCards() {
  const [data, setData] = useState<{ strategies: StrategyDto[]; performance: StrategyPerformanceDto[] }>();
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    const api = new StrategyApiClient();
    Promise.all([api.list(), api.performance()])
      .then(([strategies, performance]) => {
        if (current) setData({ strategies, performance });
      })
      .catch(() => {
        if (current) setError("Could not load strategies.");
      });
    return () => { current = false; };
  }, []);

  const strategies = data?.strategies.filter((strategy) => !strategy.archivedAt) ?? [];
  const statsById = new Map(data?.performance.map((stats) => [stats.strategyId, stats] as const));

  return (
    <section className="min-w-0 text-slate-100">
      <h2 className="mb-4 text-2xl font-bold">Strategies</h2>
      {error ? <p role="alert">{error}</p> : !data ? <p role="status">Loading strategies…</p>
        : strategies.length === 0 ? <p className="text-slate-400">No strategies to display.</p>
        : (
          <div className="flex snap-x snap-proximity gap-3 overflow-x-auto pb-3 sm:grid sm:grid-cols-2 sm:overflow-visible lg:grid-cols-3 2xl:grid-cols-4">
            {strategies.map((strategy) => (
              <StrategyCard key={strategy.id} strategy={strategy} stats={statsById.get(strategy.id)} />
            ))}
          </div>
        )}
    </section>
  );
}
