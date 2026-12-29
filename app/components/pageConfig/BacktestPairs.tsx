import { useEffect, useState } from "react";
import { MINUTE_MS } from "@/src/modules/market/backtest/retention";

type Update = {
  status: "QUEUED" | "RUNNING" | "COMPLETE" | "INCOMPLETE" | "FAILED";
  targetFrom: string;
  targetTo: string;
  coveredFrom: string | null;
  coveredTo: string | null;
  scanned: number;
  present: number;
  deleted: number;
  error: string | null;
};

const date = (value: string | number) => new Date(value).toLocaleString();
const active = (update?: Update) => update?.status === "QUEUED" || update?.status === "RUNNING";

export default function BacktestPairs({ title, symbols }: { title: string; symbols: string[] }) {
  const [updates, setUpdates] = useState<Record<string, Update>>({});
  const [starting, setStarting] = useState<string>();
  const [error, setError] = useState("");
  const refresh = async (signal?: AbortSignal) => {
    const response = await fetch("/api/backtest-pairs", { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Could not load candle coverage.");
    const body = await response.json() as { pairs: { symbol: string; backtestCandleUpdate: Update | null }[] };
    setUpdates(Object.fromEntries(body.pairs.flatMap(({ symbol, backtestCandleUpdate }) =>
      backtestCandleUpdate ? [[symbol, backtestCandleUpdate]] : [])));
  };
  useEffect(() => {
    if (window.location.hash === "#backtest-pairs") {
      document.getElementById("backtest-pairs")?.scrollIntoView();
    }
  }, []);
  const enabled = symbols.length > 0;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { await refresh(controller.signal); }
      catch { if (!controller.signal.aborted) setError("Could not load candle coverage."); }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled]);

  async function start(symbol: string) {
    setStarting(symbol);
    setError("");
    try {
      const response = await fetch("/api/backtest-pairs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbol }),
      });
      if (!response.ok) throw new Error((await response.json()).error?.message ?? "Could not queue update.");
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not queue update.");
    } finally { setStarting(undefined); }
  }

  return <section id="backtest-pairs" className="scroll-mt-4">
    <h2 className="my-3 text-xl font-semibold">{title}</h2>
    {!symbols.length && <p className="ml-8 text-sm text-slate-400">No pairs marked for backtest.</p>}
    {error && <p role="alert" className="ml-8 text-sm text-rose-300">{error}</p>}
    <ul className="space-y-2 sm:ml-8">
      {[...symbols].sort().map((symbol) => {
        const update = updates[symbol];
        const expected = update ? (Date.parse(update.targetTo) - Date.parse(update.targetFrom)) / MINUTE_MS : 0;
        return <li key={symbol} className="max-w-3xl space-y-2 rounded-lg border border-slate-700 bg-slate-900 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">{symbol} <span className="text-sm text-slate-400">· 1m</span></h3>
            <button type="button" disabled={Boolean(starting) || active(update)} onClick={() => void start(symbol)}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50">
              {starting === symbol ? "Queuing…" : "Update candles"}
            </button>
          </div>
          {update ? <>
            <p className="text-sm text-slate-300">Requested: {date(update.targetFrom)} – {date(Date.parse(update.targetTo) - MINUTE_MS)}</p>
            <p className="text-sm text-slate-300">{update.coveredFrom && update.coveredTo
              ? `Available: ${date(update.coveredFrom)} – ${date(update.coveredTo)}` : "No candles available yet."}</p>
            {active(update) && <div>
              <progress aria-label={`${symbol} candle update`} className="w-full accent-blue-500"
                value={update.scanned} max={expected} />
              <p role="status" className="text-sm text-slate-400">{update.status === "QUEUED" ? "Queued" :
                `${Math.floor(update.scanned * 100 / expected)}% checked · ${update.present.toLocaleString()} candles available`}</p>
            </div>}
            {update.status === "COMPLETE" && <p className="text-sm text-emerald-300">Complete coverage</p>}
            {update.status === "INCOMPLETE" && <p className="text-sm text-amber-300">{(expected - update.present).toLocaleString()} minutes missing</p>}
            {update.status === "FAILED" && <p role="alert" className="text-sm text-rose-300">{update.error}</p>}
            {update.deleted > 0 && <p className="text-xs text-slate-400">{update.deleted.toLocaleString()} expired candles removed</p>}
          </> : <p className="text-sm text-slate-400">No candle update yet.</p>}
        </li>;
      })}
    </ul>
  </section>;
}
