"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import type { PairDto } from "@/src/modules/pair/dto/PairDto";
import { MARKET_INTERVALS } from "@/src/shared/domain/MarketInterval";
import { CANDIDATES_PER_ROUND, DEFAULT_MUTATION_PARAMETERS, DEFAULT_TRAINING_ROUNDS, MAX_TRAINING_ROUNDS,
  trainingParameters } from "@/src/modules/strategy/training/mutations";
import type { TrainingJobView, TrainingScore } from "@/src/modules/strategy/training/types";

const control = "w-full rounded-lg border border-slate-600 bg-slate-950 px-3 py-2";
const panel = "min-w-0 space-y-4 rounded-2xl border border-slate-700 bg-slate-900 p-4 sm:p-5";
const button = "rounded-lg border border-slate-600 px-4 py-2 text-sm font-semibold hover:bg-slate-800 disabled:opacity-50";
const money = (profit: number) => `${profit < 0 ? "-" : ""}$${Math.abs(profit).toFixed(2)}`;

function ProfitChart({ history }: { history: TrainingScore[] }) {
  if (!history.length) return <p className="text-sm text-slate-400">The chart updates after each completed round.</p>;
  const points = history.map(({ profit }) => Number(profit));
  let best = -Infinity;
  const records = points.map(value => {
    best = Math.max(best, value);
    return best;
  });
  const min = Math.min(0, ...points);
  const max = Math.max(0, ...points);
  const pad = Math.max((max - min) * 0.1, 0.01);
  const y = (value: number) => 15 + (max + pad - value) * 150 / (max - min + 2 * pad);
  const x = (index: number) => 68 + index * 480 / Math.max(1, points.length - 1);
  return <figure>
    <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-300">
      <span className="text-emerald-300">● Best in round</span>
      <span className="text-amber-300">┄ Best so far</span>
    </figcaption>
    <svg viewBox="0 0 570 200" role="img" aria-label="Best net profit each round and best net profit so far" className="w-full">
    {[max + pad, 0, min - pad].map(value => <g key={value}>
      <line x1="65" x2="553" y1={y(value)} y2={y(value)} stroke="#475569" strokeDasharray={value === 0 ? "4 3" : undefined} />
      <text x="59" y={y(value) + 4} textAnchor="end" fill="#cbd5e1" fontSize="11">{money(value)}</text>
    </g>)}
    <polyline fill="none" stroke="#fbbf24" strokeWidth="2" strokeDasharray="5 3"
      points={records.map((value, i) => `${x(i)},${y(value)}`).join(" ")} />
    <polyline fill="none" stroke="#34d399" strokeWidth="2" points={points.map((value, i) => `${x(i)},${y(value)}`).join(" ")} />
    {points.map((value, i) => <circle key={i} cx={x(i)} cy={y(value)} r={points.length > 100 ? 1.6 : 3.2} fill="#6ee7b7">
      <title>{`Round ${i + 1} · ${money(value)} · ${history[i].trades} closed trades · Best so far: ${money(records[i])}`}</title>
    </circle>)}
    <text x="68" y="185" fill="#cbd5e1" fontSize="11">Round 1</text>
    {points.length > 1 && <text x="548" y="185" textAnchor="end" fill="#cbd5e1" fontSize="11">Round {points.length}</text>}
    </svg>
  </figure>;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store",
    ...options, headers: options?.body ? { "Content-Type": "application/json" } : undefined });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? "Request failed.");
  return result;
}

const comparisonSymbols: Record<string, string> = { LT: "<", LTE: "≤", GT: ">", GTE: "≥" };
const parameterScopes: Record<string, string> = {
  entry: "Entry", exit: "Exit", entryPolicy: "Entry policy", dynamicBreakout: "Dynamic breakout template",
};

function parameterGroupName(path: string[]) {
  const [scope, ...rule] = path;
  const branch = rule.map(part => /^\d+$/.test(part) ? String(Number(part) + 1) : part.toUpperCase());
  return [parameterScopes[scope] ?? scope, ...branch].join(" · ");
}

function MutationFields({ parameters, steps, maximum }: {
  parameters: ReturnType<typeof trainingParameters>;
  steps?: Record<string, number>;
  maximum?: number;
}) {
  const groups = new Map<string, typeof parameters>();
  for (const field of parameters) {
    const key = field.path.slice(0, -1).join(".");
    const group = groups.get(key);
    if (group) group.push(field);
    else groups.set(key, [field]);
  }
  return <>
    <h2 className="text-lg font-semibold">Mutation settings</h2>
    {!parameters.length && <p className="text-sm text-slate-400">This strategy version has no numeric parameters available for training.</p>}
    <p className="text-sm text-slate-400">Each mutation changes up to the selected number of parameters.
      Each round includes three fresh candidates within ±30% of the parent. A step of 0 keeps a parameter fixed.</p>
    <label className="block max-w-xs">Mutation parameters (max)
      <input required className={control} name="mutationParameters" type="number" min="1" max={parameters.length || 1}
        defaultValue={maximum ?? Math.min(DEFAULT_MUTATION_PARAMETERS, parameters.length || 1)} />
    </label>
    <div className="grid gap-3 md:grid-cols-2">
      {Array.from(groups, ([key, fields]) => {
        const { indicator, operator, path } = fields[0];
        return <fieldset key={key} className="min-w-0 space-y-2 rounded-lg border border-slate-700 px-3 pb-3">
          <legend className="px-1 text-sm font-medium">{parameterGroupName(path.slice(0, -1))}
            {indicator && <span className="text-cyan-300"> · {indicator}</span>}
          </legend>
          {fields.map(field => {
            const name = field.path.at(-1);
            const comparison = name === "value" && operator ? comparisonSymbols[operator] ?? operator : "";
            return <label key={field.key} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 break-words">{name} <span className="text-slate-300">{comparison} {field.value}</span></span>
              <span className="flex items-center gap-2 text-slate-400">
                <span>Step</span>
                <input required className={`${control} max-w-24`} name={field.key} type="number" step={field.integer ? "1" : "any"} min="0"
                  defaultValue={steps ? steps[field.key] ?? 0 : field.step} />
              </span>
            </label>;
          })}
        </fieldset>;
      })}
    </div>
  </>;
}

function readMutation(data: FormData, parameters: ReturnType<typeof trainingParameters>) {
  return { mutationParameters: Number(data.get("mutationParameters")),
    steps: Object.fromEntries(parameters.map(({ key }) => [key, Number(data.get(key))])) };
}

export default function TrainingPage({ id }: { id: string }) {
  const endpoint = `/api/strategies/${encodeURIComponent(id)}/training`;
  const [strategy, setStrategy] = useState<StrategyDto>();
  const [pairs, setPairs] = useState<PairDto[]>([]);
  const [symbol, setSymbol] = useState("");
  const [timeframe, setTimeframe] = useState("15m");
  const [job, setJob] = useState<TrainingJobView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const latest = strategy?.versions.at(-1);
  const parameters = useMemo(() => latest ? trainingParameters(latest.definition) : [], [latest]);
  const pausedParameters = useMemo(() => job?.base ? trainingParameters(job.base) : [], [job?.base]);
  const active = job?.status === "QUEUED" || job?.status === "RUNNING" || job?.status === "PAUSED";

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    Promise.all([request<{ strategy: StrategyDto }>(`/api/strategies/${encodeURIComponent(id)}`, options),
      request<{ data: PairDto[] }>("/api/pairs", options)])
      .then(([{ strategy }, { data }]) => {
        if (controller.signal.aborted) return;
        const marked = data.filter(pair => pair.markedForBacktest);
        setStrategy(strategy);
        setPairs(marked);
        setSymbol(marked.find(pair => pair.pair === "SOLUSDC")?.pair ?? marked[0]?.pair ?? "");
      })
      .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { job } = await request<{ job: TrainingJobView | null }>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) setJob(job);
      } catch (reason) { if (!controller.signal.aborted) setError((reason as Error).message); }
      if (!controller.signal.aborted) timeout = setTimeout(refresh, 1500);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [endpoint]);

  async function submit(method: "POST" | "PATCH", body: object) {
    setPending(true);
    setError("");
    try {
      const result = await request<{ job: TrainingJobView }>(endpoint, { method, body: JSON.stringify(body) });
      setJob(result.job);
    } catch (reason) { setError((reason as Error).message); }
    finally { setPending(false); }
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void submit("POST", { strategyVersionId: latest?.id, symbol, timeframe, from: data.get("from"), to: data.get("to"),
      balance: data.get("balance"), perTrade: data.get("perTrade"), maxOpenPositions: Number(data.get("maxOpenPositions")),
      rounds: Number(data.get("rounds")),
      ...readMutation(data, parameters) });
  }

  const done = job ? job.completedRounds * CANDIDATES_PER_ROUND + job.completedTrials : 0;
  const total = job ? job.rounds * CANDIDATES_PER_ROUND : 0;
  return <main className="mx-auto max-w-5xl space-y-5 p-4 text-slate-100 sm:p-6">
    <Link href={`/strategies/${id}`} className="text-sm text-cyan-300 hover:underline">← Strategy</Link>
    <header>
      <h1 className="text-2xl font-bold">Mutation training</h1>
      {strategy && <p className="text-slate-400">{strategy.name} · v{latest?.version}</p>}
    </header>
    {error && <p role="alert" className="text-sm text-rose-300">{error} <Link href="/?view=config#backtest-pairs" className="text-cyan-300 underline">Backtest pairs</Link></p>}
    {job && <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Training progress</h2>
        <div className="flex gap-2">
          {job.status === "QUEUED" || job.status === "RUNNING" ? <button className={button} disabled={pending}
            onClick={() => void submit("PATCH", { jobId: job.id, action: "pause" })}>Pause</button> : null}
          {job.status === "PAUSED" && <button type="submit" form="resume-training" className={button} disabled={pending}>Resume</button>}
          {active && <button className={button} disabled={pending}
            onClick={() => void submit("PATCH", { jobId: job.id, action: "stop" })}>Stop</button>}
        </div>
      </div>
      <p className="text-sm text-slate-400">{job.settings.symbol} · {job.settings.timeframe} ·
        {" "}{job.settings.from.slice(0, 10)} – {job.settings.to.slice(0, 10)} · v{job.settings.strategyVersion}</p>
      {job.status === "PAUSED" && <>
        <p className="text-sm text-slate-400">
          Balance {job.settings.execution.assignedBudget} USDC · {job.settings.execution.amountPerPosition} USDC per trade ·
          {" "}{job.settings.maxOpenPositions} max open positions · {job.rounds} rounds
        </p>
        <form id="resume-training" key={job.id} className="space-y-3" onSubmit={event => {
          event.preventDefault();
          void submit("PATCH", { jobId: job.id, action: "resume",
            mutation: readMutation(new FormData(event.currentTarget), pausedParameters) });
        }}>
          <p className="text-sm text-slate-400">Changes apply when the next set of candidates is generated.</p>
          <fieldset disabled={pending} className="space-y-3">
            <MutationFields parameters={pausedParameters} steps={job.settings.steps} maximum={job.settings.mutationParameters} />
          </fieldset>
        </form>
      </>}
      <progress aria-label="Training progress" value={done} max={total} className="w-full accent-emerald-500" />
      <p role="status" className="text-sm text-slate-300">{job.status} · {job.completedRounds}/{job.rounds} rounds · {done}/{total} backtests</p>
      {job.status === "RUNNING" && (
        <p className="text-sm text-slate-400">{job.trialProgress === null
          ? "Preparing the next backtest…"
          : `Backtest ${done + 1} of ${total} · ${job.trialProgress}%`}</p>
      )}
      {job.freshFallbackRound != null && <p className="text-sm text-amber-300">
        Round {job.freshFallbackRound}: Could not generate three new fresh candidates within ±30%.
        {active ? " Training continues with regular mutations in their place." : " Regular mutations replaced the three fresh candidates."}
      </p>}
      {job.error && <p role="alert" className="text-sm text-rose-300">{job.error}</p>}
      <ProfitChart history={job.history} />
      {job.best && <details>
        <summary className="cursor-pointer">Best overall · {money(Number(job.best.profit))} · {job.best.trades} closed trades</summary>
        <pre className="mt-2 overflow-auto text-xs">{JSON.stringify(job.best.definition, null, 2)}</pre>
      </details>}
    </section>}
    <form className={`${panel}${active ? " hidden" : ""}`} onSubmit={start}>
      <fieldset disabled={pending || active || !latest || Boolean(strategy?.archivedAt)} className="space-y-4">
        <h2 className="text-lg font-semibold">Backtest settings</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label>Pair<select required className={control} value={symbol} onChange={event => setSymbol(event.target.value)}>
            <option value="">Select a pair</option>{pairs.map(pair => <option key={pair.pair}>{pair.pair}</option>)}
          </select></label>
          <label>Timeframe<select className={control} value={timeframe} onChange={event => setTimeframe(event.target.value)}>
            {MARKET_INTERVALS.map(interval => <option key={interval}>{interval}</option>)}
          </select></label>
          <label>From<input required className={control} name="from" type="date" defaultValue="2026-10-01" /></label>
          <label>To<input required className={control} name="to" type="date" defaultValue="2026-12-20" /></label>
          <label>Balance (USDC)<input required className={control} name="balance" type="number" step="any" min="0.00000001" defaultValue="60" /></label>
          <label>Per trade (USDC)<input required className={control} name="perTrade" type="number" step="any" min="0.00000001" defaultValue="8" /></label>
          <label>Max open positions<input required className={control} name="maxOpenPositions" type="number" min="1" defaultValue="5" /></label>
          <label>Rounds<input required className={control} name="rounds" type="number" min="1" max={MAX_TRAINING_ROUNDS} defaultValue={DEFAULT_TRAINING_ROUNDS} /></label>
        </div>
        {latest && <MutationFields key={latest.version} parameters={parameters} />}
        <button type="submit" className={`${button} bg-emerald-700`} disabled={!parameters.length || !symbol}>Start training</button>
      </fieldset>
    </form>
  </main>;
}
