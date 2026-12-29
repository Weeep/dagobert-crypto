"use client";

import Link from "next/link";
import Big from "big.js";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { MARKET_INTERVALS } from "@/src/shared/domain/MarketInterval";

type PaperTest = {
  id: string; name: string; pairSymbol: string; assignedBudget: string;
  amountPerPosition: string; maxOpenPositions: number; strategyVersionId: string;
  timeframe: string; status: "DRAFT" | "ACTIVE" | "EXIT_ONLY" | "INACTIVE" | "ARCHIVED";
  openCount: number; totalCount: number; quantityDecimals: number;
  cash: string; equity: string; realizedPnl: string; unrealizedPnl: string;
  updatedAt: string; archivedAt: string | null;
  lastCheckedAt: string | null; lastDecision: string | null;
};
type PaperPosition = {
  id: string; status: "OPEN" | "CLOSED"; openedAt: string; closedAt: string | null;
  quantity: string; entryPrice: string; exitPrice: string | null; pnl: string | null;
  entryFee: string; exitFee: string | null;
};
type Strategy = {
  name: string; archivedAt: string | null; versions: { id: string; version: number }[];
};
type Action = "activate" | "deactivate" | "archive";
const endpoint = "/api/paper-tests";
const button = "rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-cyan-600 disabled:opacity-50";
const control = "mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2";
const statusLabel = { DRAFT: "Draft", ACTIVE: "Active", EXIT_ONLY: "Exit only", INACTIVE: "Inactive", ARCHIVED: "Archived" } as const;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, cache: "no-store" });
  if (response.status === 401) throw new Error("Please sign in again to continue.");
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || "Request failed. Please try again.");
  return data as T;
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0 break-words"><dt className="text-xs opacity-70">{label}</dt><dd className="font-semibold tabular-nums">{children}</dd></div>;
}

const usdc = (value: string | Big) => `${new Big(value).toFixed(2)} USDC`;

function PositionCard({ position: p, pair, decimals }: { position: PaperPosition; pair: string; decimals: number }) {
  return <article className="relative min-w-0 rounded-xl bg-white py-3 pl-5 pr-3 text-gray-900 shadow">
    <span className={`absolute bottom-2 left-1 top-2 w-1 rounded-full ${p.status === "OPEN" ? "bg-green-500" : "bg-slate-500"}`} />
    <header className="mb-2 flex items-center justify-between gap-2">
      <h3 className="font-bold">{pair}</h3>
      <span className={`rounded px-2 py-1 text-xs font-semibold ${p.status === "OPEN" ? "bg-green-100" : "bg-slate-200"}`}>{p.status === "OPEN" ? "Open" : "Sold"}</span>
    </header>
    <dl className="grid grid-cols-2 gap-2 text-sm">
      <Figure label="Bought">{new Date(p.openedAt).toLocaleString()}</Figure>
      <Figure label="Quantity">{new Big(p.quantity).toFixed(Math.min(18, Math.max(0, decimals)))}</Figure>
      <Figure label="Buy price">{usdc(p.entryPrice)}</Figure>
      <Figure label="Buy fee">{usdc(p.entryFee)}</Figure>
      {p.closedAt && <Figure label="Sold">{new Date(p.closedAt).toLocaleString()}</Figure>}
      {p.exitPrice !== null && <Figure label="Sell price">{usdc(p.exitPrice)}</Figure>}
      {p.exitFee !== null && <Figure label="Sell fee">{usdc(p.exitFee)}</Figure>}
      {p.pnl !== null && <Figure label="Profit / loss">{usdc(p.pnl)}</Figure>}
    </dl>
  </article>;
}

export default function PaperTests({ id }: { id?: string }) {
  const router = useRouter();
  const [tests, setTests] = useState<PaperTest[]>([]);
  const [positions, setPositions] = useState<PaperPosition[]>([]);
  const [pairs, setPairs] = useState<string[]>([]);
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [showNew, setShowNew] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [optionsReady, setOptionsReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const requestSequence = useRef(0);

  const refresh = async (signal?: AbortSignal) => {
    const seq = ++requestSequence.current;
    try {
      if (id) {
        const { test, positions } = await request<{ test: PaperTest; positions: PaperPosition[] }>(
          `${endpoint}/${encodeURIComponent(id)}`, { signal });
        if (seq === requestSequence.current && !signal?.aborted) { setTests([test]); setPositions(positions); }
      } else {
        const { tests } = await request<{ tests: PaperTest[] }>(endpoint, { signal });
        if (seq === requestSequence.current && !signal?.aborted) setTests(tests);
      }
    } finally {
      if (seq === requestSequence.current && !signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    const run = () => {
      if (busyRef.current) return;
      void refresh(controller.signal).catch((err: Error) => {
        if (!controller.signal.aborted) setError(err.message);
      });
    };
    run();
    const timer = window.setInterval(run, 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
    // refresh reads only the route id and stable React state setters/refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    if (showNew || tests.length > 0) {
      void request<{ strategies: Strategy[] }>("/api/strategies", { signal: controller.signal }).then((s) => {
        if (!controller.signal.aborted) setStrategies(s.strategies);
      }).catch((err: Error) => { if (!controller.signal.aborted) setError(err.message); });
    }
    if (showNew) {
      setOptionsReady(false);
      void request<{ data: { pair: string }[] }>("/api/pairs", { signal: controller.signal }).then((p) => {
        if (!controller.signal.aborted) {
          setPairs(p.data.map(({ pair }) => pair).filter((symbol) => symbol.endsWith("USDC")).sort());
          setOptionsReady(true);
        }
      }).catch((err: Error) => { if (!controller.signal.aborted) setError(err.message); });
    }
    return () => controller.abort();
  }, [showNew, tests.length]);

  async function mutate(fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await fn(); await refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : "Request failed"); }
    finally { busyRef.current = false; setBusy(false); }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    void mutate(async () => {
      await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, maxOpenPositions: Number(values.maxOpenPositions) }) });
      setShowNew(false);
    });
  }

  function change(test: PaperTest, action: Action) {
    if (action === "archive" && !window.confirm(`Archive “${test.name}”? Its trade history will remain available.`)) return;
    void mutate(async () => {
      await request(`${endpoint}/${encodeURIComponent(test.id)}`, { method: "PATCH",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      if (id && action === "archive") router.refresh();
    });
  }

  const versions = strategies.flatMap((strategy) => strategy.versions.map((version) => ({
    ...version, name: strategy.name, archived: Boolean(strategy.archivedAt)
  })));
  const selected = tests.filter((t) => id || showArchived || !t.archivedAt && t.status !== "ARCHIVED");

  return <main className="mx-auto max-w-6xl space-y-5 p-4 sm:p-8">
    <nav aria-label="Breadcrumb" className="flex flex-wrap gap-2 text-sm text-cyan-300">
      <Link href="/">Dagobert</Link><span>/</span><span className="text-slate-300">Test</span><span>/</span>
      <Link href="/paper-tests">Paper test</Link>{id && tests[0] && <><span>/</span><span className="break-all text-slate-300">{tests[0].name}</span></>}
    </nav>
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-3xl font-bold">{id ? tests[0]?.name ?? "Paper test" : "Paper tests"}</h1>
        <p className="mt-1 text-sm text-slate-300">Live market data, simulated trades only. No Binance orders.</p></div>
      {!id && <button className={button} type="button" aria-expanded={showNew} onClick={() => { setError(""); setShowNew(!showNew); }}>{showNew ? "Cancel" : "New"}</button>}
    </header>
    {error && <p role="alert" className="rounded-lg border border-red-500 bg-red-950 p-3">{error} <Link href="/login" className="underline">Sign in</Link></p>}
    {showNew && <form onSubmit={create} className="space-y-4 rounded-xl border border-slate-700 bg-slate-800 p-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label>Name<input name="name" className={control} required maxLength={100} /></label>
        <label>Pair<select name="pairSymbol" className={control} required defaultValue=""><option value="" disabled>Choose a configured pair</option>
          {pairs.map((pair) => <option key={pair}>{pair}</option>)}</select></label>
        <label>Candle interval<select name="timeframe" className={control} defaultValue="15m">{MARKET_INTERVALS.map((tf) => <option key={tf}>{tf}</option>)}</select></label>
        <label>Initial budget (USDC)<input name="assignedBudget" className={control} type="number" step="any" min="0.00000001" defaultValue="55" required /></label>
        <label>Amount per trade (USDC)<input name="amountPerPosition" className={control} type="number" step="any" min="0.00000001" defaultValue="10" required /></label>
        <label>Max open positions<input name="maxOpenPositions" className={control} type="number" step="1" min="1" defaultValue="1" required /></label>
        <label>Strategy version<select name="strategyVersionId" className={control} required defaultValue=""><option value="" disabled>Choose a strategy</option>
          {versions.filter((v) => !v.archived).map((v) => <option key={v.id} value={v.id}>{v.name} · v{v.version}</option>)}</select></label>
      </div>
      {optionsReady && !pairs.length && <p className="text-sm text-slate-300">Add a USDC pair in Config before creating a test.</p>}
      <button className={button} disabled={busy || !optionsReady || !pairs.length || !versions.some((v) => !v.archived)}>Create</button>
    </form>}
    {!id && <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" checked={showArchived}
      onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>}
    {loading && <p aria-live="polite">Loading paper tests…</p>}
    {!id && !loading && !error && !selected.length && <p className="text-slate-300">No paper tests yet.</p>}
    <div className={id ? "" : "grid gap-4 md:grid-cols-2"}>
      {selected.map((test) => {
        const version = versions.find((v) => test.strategyVersionId === v.id);
        const archived = test.status === "ARCHIVED" || !!test.archivedAt;
        const active = test.status === "ACTIVE";
        return <article className="space-y-4 rounded-xl border border-slate-700 bg-slate-800 p-4" key={test.id}>
          <div className="flex items-center justify-between gap-2">
            {id ? <span className="font-bold">{test.pairSymbol} · {test.timeframe}</span> :
              <Link className="break-all text-lg font-bold text-cyan-300 hover:underline" href={`/paper-tests/${encodeURIComponent(test.id)}`}>{test.name}</Link>}
            <span className="shrink-0 rounded-full bg-slate-700 px-3 py-1 text-xs">{archived && test.status === "EXIT_ONLY" ? "Archived · exits active" : statusLabel[test.status]}</span>
          </div>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
            <Figure label="Market">{test.pairSymbol} · {test.timeframe}</Figure>
            <Figure label="Strategy">{version ? `${version.name} · v${version.version}` : test.strategyVersionId}</Figure>
            <Figure label="Transactions (open / total)">{test.openCount}/{test.totalCount}</Figure>
            <Figure label="Max open positions">{test.maxOpenPositions}</Figure>
            <Figure label="Initial budget">{usdc(test.assignedBudget)}</Figure>
            <Figure label="Per trade">{usdc(test.amountPerPosition)}</Figure>
            <Figure label="Available balance">{usdc(test.cash)}</Figure>
            <Figure label="Open position value">{usdc(new Big(test.equity).minus(test.cash))}</Figure>
            <Figure label="Equity">{usdc(test.equity)}</Figure>
            <Figure label="Realized profit / loss">{usdc(test.realizedPnl)}</Figure>
            <Figure label="Unrealized profit / loss">{usdc(test.unrealizedPnl)}</Figure>
          </dl>
          {(active || test.status === "EXIT_ONLY") && <p className="text-sm text-slate-300">
            {test.lastCheckedAt ? `Last market check: ${new Date(test.lastCheckedAt).toLocaleString()}` : "Waiting for the paper worker’s first market check."}
            {test.lastDecision ? ` · ${test.lastDecision.toLowerCase().replaceAll("_", " ")}` : ""}
          </p>}
          {test.status === "EXIT_ONLY" && <p className="text-sm text-amber-200">No new buys. Stops, targets and timed exits remain active for open positions.</p>}
          {!archived && <div className="flex flex-wrap gap-2">
            <button className={button} disabled={busy} onClick={() => change(test, active ? "deactivate" : "activate")}>{active ? "Deactivate" : "Activate"}</button>
            <button className="rounded-lg border border-slate-500 px-4 py-2 text-sm hover:bg-slate-700 disabled:opacity-50" disabled={busy} onClick={() => change(test, "archive")}>Archive</button>
          </div>}
        </article>;
      })}
    </div>
    {id && tests[0] && <section>
      <h2 className="mb-3 text-xl font-bold">Transactions</h2>
      {!positions.length ? <p className="text-slate-300">No simulated transactions yet.</p> :
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{positions.map((position) => <PositionCard key={position.id} position={position} pair={tests[0].pairSymbol} decimals={tests[0].quantityDecimals} />)}</div>}
    </section>}
  </main>;
}
