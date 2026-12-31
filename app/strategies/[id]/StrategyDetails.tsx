"use client";

import { BacktestButton } from "../../components/pageBot/BacktestDialog";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { BacktestAnatomyStrategy } from "@/pages/api/backtests";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import type { StrategyDefinitionV1, StrategyValidationIssue } from "@/src/modules/strategy/domain/StrategyDefinition";
import { RunList, StrategyJsonDialog, type VisibleStrategy } from "../../backtests/BacktestRuns";
import { RunningTrainingBadge, useRunningTraining } from "../../components/pageBot/RunningTraining";
import { StrategyApiClient } from "../../components/pageBot/StrategyApiClient";
import { StrategyRuleBuilder, parseStrategyJson } from "../../components/pageBot/StrategyRuleBuilder";
import { listStrategyPaperTests, strategyDisplayName, type StrategyPaperTest } from "../../components/pageBot/StrategyPaperTests";

const button = "rounded-lg border border-slate-600 px-4 py-2 text-sm font-semibold hover:bg-slate-800 disabled:opacity-50";

async function loadBacktests() {
  const response = await fetch("/api/backtests", { cache: "no-store" });
  if (!response.ok) throw new Error("Could not load backtests.");
  return await response.json() as { strategies: BacktestAnatomyStrategy[] };
}

export default function StrategyDetails({ id }: { id: string }) {
  const runningTraining = useRunningTraining();
  const [strategy, setStrategy] = useState<StrategyDto>();
  const [history, setHistory] = useState<BacktestAnatomyStrategy>();
  const [paperTests, setPaperTests] = useState<StrategyPaperTest[]>([]);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<StrategyDefinitionV1>();
  const [description, setDescription] = useState("");
  const [json, setJson] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [issues, setIssues] = useState<StrategyValidationIssue[]>([]);
  const [visibleStrategy, setVisibleStrategy] = useState<VisibleStrategy | null>(null);

  useEffect(() => {
    let current = true;
    const api = new StrategyApiClient();
    Promise.all([api.list(), loadBacktests(), listStrategyPaperTests()])
      .then(([strategies, results, tests]) => {
        if (!current) return;
        const selected = strategies.find((item) => item.id === id);
        if (!selected) throw new Error("Strategy not found.");
        setStrategy(selected);
        setHistory(results.strategies.find((item) => item.id === id));
        setPaperTests(tests);
      })
      .catch((error: unknown) => {
        if (current) setLoadError(error instanceof Error ? error.message : "Could not load the strategy.");
      });
    return () => { current = false; };
  }, [id]);

  useEffect(() => {
    if (!strategy) return;
    const anchor = window.location.hash;
    if (anchor === "#backtests" || anchor === "#paper-tests") {
      document.getElementById(anchor.slice(1))?.scrollIntoView();
    }
  }, [strategy]);

  const latest = strategy?.versions.at(-1);
  function changeDefinition(next: StrategyDefinitionV1) {
    setDraft(next);
    setJson(JSON.stringify(next, null, 2));
    setJsonError("");
    setIssues([]);
  }

  function editJson(value: string) {
    setJson(value);
    const parsed = parseStrategyJson(value);
    setIssues(parsed.issues);
    const renamed = parsed.definition && parsed.definition.name !== latest?.definition.name;
    setJsonError(renamed ? "The strategy name is fixed on this page." : parsed.error);
    if (parsed.definition && !renamed) setDraft(parsed.definition);
  }

  async function save() {
    if (!strategy || !draft || jsonError) return;
    setSaving(true);
    setSaveError("");
    try {
      const api = new StrategyApiClient();
      const validation = await api.validate(draft);
      setIssues(validation.issues);
      if (!validation.valid) throw new Error("The strategy contains validation errors.");
      const version = await api.addVersion(strategy.id, draft);
      setStrategy({ ...strategy, versions: [...strategy.versions, version] });
      setEditing(false);
      if (description !== strategy.description) {
        try {
          const updated = await api.update(strategy.id, { description });
          setStrategy(updated);
        } catch {
          setSaveError("The new version was saved. The description could not be updated.");
        }
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the strategy.");
    } finally {
      setSaving(false);
    }
  }

  const name = strategy ? strategyDisplayName(strategy.name) : "";
  const definition = editing ? draft : latest?.definition;
  const versions = new Set(strategy?.versions.map((version) => version.id));
  const usage = paperTests.filter((test) => versions.has(test.strategyVersionId));
  const runs = history?.versions.flatMap((version) => version.runs.map((run) => ({ version, run }))) ?? [];
  runs.sort((a, b) => Date.parse(b.run.startedAt ?? "") - Date.parse(a.run.startedAt ?? ""));
  const groups = [
    { title: "Profitable", rows: runs.filter(({ run }) => Number(run.netProfit) > 0) },
    { title: "Losing", rows: runs.filter(({ run }) => Number(run.netProfit) < 0) },
    { title: "Break-even or no result", rows: runs.filter(({ run }) => !Number(run.netProfit)) },
  ];
  const builderProps = definition ? {
    definition, onChange: changeDefinition, json: editing ? json : JSON.stringify(definition, null, 2),
    onJsonChange: editJson, jsonError: editing ? jsonError : "", issues: editing ? issues : [],
    description: editing ? description : strategy?.description, onDescriptionChange: setDescription,
    hideName: true,
  } : null;

  const editorClass = editing ? "min-w-0" :
    "min-w-0 [&_input]:border-transparent [&_input]:bg-transparent [&_select]:appearance-none [&_select]:border-transparent [&_select]:bg-transparent [&_textarea]:resize-none [&_textarea]:border-transparent [&_textarea]:bg-transparent [&_button]:hidden";

  return (
    <main className="min-h-screen bg-slate-950 p-4 text-slate-100 md:p-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <Link href="/?view=strategies" className="text-sm font-semibold text-cyan-300">← Strategies</Link>
        {loadError ? <p role="alert">{loadError}</p> : !strategy ? <p role="status">Loading strategy…</p> : <>
          <header className="flex flex-wrap items-start justify-between gap-3">
            <h1 className="min-w-0 break-words text-3xl font-bold">{name}</h1>
            <div className="flex flex-wrap gap-2">
              {latest && (editing ? <>
                <button type="button" className={button} disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
                <button type="button" className={button} disabled={saving || Boolean(jsonError)} onClick={() => void save()}>Save new version</button>
              </> : <button type="button" className={button} disabled={saving || Boolean(strategy.archivedAt)} onClick={() => {
                changeDefinition(latest.definition);
                setDescription(strategy.description);
                setSaveError("");
                setEditing(true);
              }}>Edit</button>)}
              <BacktestButton strategy={strategy} onSavedRun={() => {
                void loadBacktests().then(({ strategies }) => setHistory(strategies.find((item) => item.id === id)))
                  .catch(() => setSaveError("The run was saved. Reload the page to refresh Backtest History."));
              }} />
              <Link href={`/strategies/${id}/training`} className={button}>Train</Link>
              {runningTraining.has(id) && <RunningTrainingBadge />}
              <a href="#backtests" className={button}>Backtest History</a>
            </div>
          </header>
          {saveError && <p role="alert" className="text-rose-300">{saveError}</p>}
          {builderProps && <>
            <fieldset disabled={!editing || saving} className={editorClass}>
              <StrategyRuleBuilder {...builderProps} sideBySide />
            </fieldset>
            <section className="min-w-0 space-y-3">
              <h2 className="text-xl font-bold">Compact editor</h2>
              <fieldset disabled={!editing || saving} className={editorClass}>
                <StrategyRuleBuilder {...builderProps} hideJson compact />
              </fieldset>
            </section>
          </>}
          <section id="backtests" className="scroll-mt-4 space-y-3">
            <h2 className="text-xl font-bold">Backtests</h2>
            {!runs.length && <p className="text-slate-400">No backtests yet.</p>}
            {groups.filter((group) => group.rows.length).map(({ title, rows }) => (
              <section key={title} className="min-w-0 overflow-hidden rounded-xl border border-slate-700 bg-slate-900">
                <h3 className="border-b border-slate-700 p-4 font-semibold">{title} · {rows.length}</h3>
                <RunList runs={rows} onShowVersion={(version) => setVisibleStrategy({ name, version })} />
              </section>
            ))}
          </section>
          <section id="paper-tests" className="scroll-mt-4">
            <h2 className="text-xl font-bold">Paper tests · {usage.length}</h2>
            {usage.length > 0 && <ul className="mt-3 space-y-2">
              {usage.map((test) => <li key={test.id}>
                <Link className="text-cyan-300 hover:underline" href={`/paper-tests/${test.id}`}>{test.name}</Link>
                <span className="ml-2 text-sm text-slate-400">{test.status}</span>
              </li>)}
            </ul>}
          </section>
        </>}
        <StrategyJsonDialog visibleStrategy={visibleStrategy} close={() => setVisibleStrategy(null)} />
      </div>
    </main>
  );
}
