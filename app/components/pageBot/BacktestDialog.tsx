"use client";

import { useEffect, useRef, useState } from "react";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import { Workbench } from "./NewBotWorkbench";
import { strategyDisplayName } from "./StrategyPaperTests";

export function BacktestButton({ strategy, onSavedRun }: { strategy: StrategyDto; onSavedRun?: () => void }) {
  const [open, setOpen] = useState(false);
  const version = strategy.versions.at(-1);
  return <>
    <button type="button" disabled={!version} onClick={() => setOpen(true)}
      className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold hover:bg-emerald-600 active:scale-95 disabled:opacity-50">Run</button>
    {open && version && <BacktestDialog strategy={strategy} version={version} onSavedRun={onSavedRun} close={() => setOpen(false)} />}
  </>;
}

function BacktestDialog({ strategy, version, close, onSavedRun }: {
  strategy: StrategyDto;
  version: StrategyDto["versions"][number];
  close: () => void;
  onSavedRun?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog ref={dialog} onClose={close} aria-label="Backtest"
    className="fixed inset-0 m-auto max-h-[90dvh] w-[min(48rem,calc(100%-1rem))] overflow-auto rounded-2xl border border-slate-700 bg-slate-950 p-4 text-slate-100 backdrop:bg-black/70 sm:p-6">
    <header className="mb-4 flex items-start justify-between gap-3">
      <div>
        <h2 className="text-2xl font-bold">Backtest</h2>
        <p className="break-words text-sm text-slate-400">{strategyDisplayName(strategy.name)} · v{version.version}</p>
      </div>
      <button type="button" onClick={() => dialog.current?.close()} className="rounded-lg border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800">Close</button>
    </header>
    <Workbench onSavedRun={onSavedRun} savedStrategy={{ id: strategy.id, versionId: version.id, definition: version.definition }} />
  </dialog>;
}
