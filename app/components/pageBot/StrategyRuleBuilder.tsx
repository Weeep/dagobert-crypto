import { guaranteesAtrSetup } from "@/src/modules/strategy/domain/AtrRetestRules";
import type { ReactNode } from "react";
import { defaultDynamicBreakout } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import type { StrategyDto } from "@/src/modules/strategy/dto/StrategyDto";
import { validateStrategyDefinition, type EntryTrigger, type StrategyDefinitionV1, type StrategyValidationIssue } from "@/src/modules/strategy/domain/StrategyDefinition";
import { StrategyRuleNode } from "./StrategyRuleNode";

const input = "w-full rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-slate-100 outline-none focus:border-cyan-500";

type Props = {
  definition: StrategyDefinitionV1; onChange: (definition: StrategyDefinitionV1) => void;
  json: string; onJsonChange: (json: string) => void; jsonError: string;
  strategies?: StrategyDto[]; selectedId?: string; onSelect?: (id: string) => void;
  description?: string; onDescriptionChange?: (value: string) => void;
  issues?: StrategyValidationIssue[]; sideBySide?: boolean; hideName?: boolean; hideJson?: boolean; compact?: boolean;
};

export function StrategyRuleBuilder({ definition, onChange, json, onJsonChange, jsonError, strategies,
  selectedId = "", onSelect, description = "", onDescriptionChange, issues = [], sideBySide = false, hideName = false, hideJson = false, compact = false }: Props) {
  const ruleSection = (title: string, color: string, node: ReactNode) => compact
    ? <details className="rounded-xl border border-slate-700 bg-slate-900 p-3">
        <summary className={`cursor-pointer py-2 font-semibold ${color}`}>{title}</summary>
        <div className="mt-2">{node}</div>
      </details>
    : <div><h3 className={`mb-2 font-semibold ${color}`}>{title}</h3>{node}</div>;
  const form = <div className="min-w-0 space-y-5">
    <section className="grid gap-4 rounded-2xl border border-slate-700 bg-slate-900 p-4 sm:p-5 md:grid-cols-2">
      {strategies && onSelect && <label className="flex flex-col gap-2 text-sm text-slate-300">Existing strategy<select className={input} value={selectedId} onChange={(e) => onSelect(e.target.value)}><option value="">New strategy</option>{strategies.filter((s) => !s.archivedAt || s.id === selectedId).map((strategy) => <option key={strategy.id} value={strategy.id}>{strategy.name} · v{strategy.versions.at(-1)?.version ?? 1}</option>)}</select></label>}
      {!hideName && <label className="flex flex-col gap-2 text-sm text-slate-300">Strategy name<input className={input} value={definition.name} onChange={(e) => onChange({ ...definition, name: e.target.value })} /></label>}
      {onDescriptionChange && <label className="flex flex-col gap-2 text-sm text-slate-300 md:col-span-2">Description<textarea className={`${input} min-h-20`} value={description} onChange={(e) => onDescriptionChange(e.target.value)} /></label>}
    </section>
    <section className="rounded-2xl border border-purple-800 bg-slate-900 p-4 sm:p-5">
      <label className="flex flex-col gap-2 text-sm">Strategy template
        <select className={input} value={definition.dynamicBreakout ? "dynamic" : definition.breakoutRetest ? "fixed" : "rules"}
          onChange={(event) => {
            const next = { ...definition };
            delete next.breakoutRetest;
            delete next.dynamicBreakout;
            if (event.target.value === "dynamic") next.dynamicBreakout = { ...defaultDynamicBreakout };
            onChange(next);
          }}>
          <option value="rules">Indicator rules</option>
          {definition.breakoutRetest && <option value="fixed" disabled>Fixed-price breakout and retest (legacy)</option>}
          <option value="dynamic">Dynamic breakout and retest (ATR)</option>
        </select>
      </label>
      {definition.dynamicBreakout && <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <p className="col-span-full text-sm text-slate-300">A close above the prior candle highs locks the breakout level and ATR. A later closed candle must retest that level. All price offsets are ATR multiples of the breakout level. Works in Paper Test and Backtest; replaces indicator rules.</p>
        {([["lookbackCandles", "Prior candles (96 = 24h on 15m)", 500],
          ["atrPeriod", "ATR period (candles)", 500], ["expiryCandles", "Setup expires after (candles)", 100]] as const)
          .map(([field, label, max]) => <label key={field} className="flex flex-col gap-2 text-sm">{label}
            <input className={input} type="number" min={1} max={max} step={1} value={definition.dynamicBreakout![field]}
              onChange={(event) => onChange({ ...definition, dynamicBreakout: { ...definition.dynamicBreakout!,
                [field]: Number(event.target.value) } })} /></label>)}
        {([["entryAtr", "Entry band width (× ATR)"], ["stopAtr", "Stop below breakout (× ATR)"],
          ["targetAtr", "Target above breakout (× ATR)"], ["entryCutoff", "Entry cutoff (optional)"],
          ["exitCutoff", "Exit cutoff (optional)"], ["timeZone", "Time zone (optional, defaults to UTC)"]] as const)
          .map(([field, label]) => <label key={field} className="flex flex-col gap-2 text-sm">{label}
            <input className={input} type={field.endsWith("Cutoff") ? "time" : "text"}
              value={definition.dynamicBreakout![field] ?? ""} onChange={(event) => onChange({
                ...definition, dynamicBreakout: { ...definition.dynamicBreakout!, [field]: event.target.value },
              })} /></label>)}
      </div>}
      {definition.breakoutRetest && <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <p className="col-span-full text-sm text-slate-300">A close above Entry low must be followed by a later candle that retests and closes above that level. Orders are simulated only if the current ask is in the entry band. This template replaces the indicator rules while enabled.</p>
        {([["entryLow", "Entry low / breakout level"], ["entryHigh", "Entry high"], ["stopLoss", "Stop loss"],
          ["takeProfit", "Take profit"], ["entryCutoff", "Entry cutoff"], ["exitCutoff", "Exit cutoff"],
          ["timeZone", "Time zone"]] as const).map(([field, label]) => <label key={field} className="flex flex-col gap-2 text-sm">{label}
          <input className={input} type={field.endsWith("Cutoff") ? "time" : "text"}
            inputMode={field === "timeZone" || field.endsWith("Cutoff") ? undefined : "decimal"}
            value={definition.breakoutRetest![field]} onChange={(event) => onChange({
              ...definition, breakoutRetest: { ...definition.breakoutRetest!, [field]: event.target.value },
            })} /></label>)}
      </div>}
    </section>
    {!definition.breakoutRetest && !definition.dynamicBreakout && <>
    <section className="rounded-2xl border border-emerald-900/70 bg-slate-900 p-4 sm:p-5"><h3 className="font-semibold text-emerald-300">Entry trigger policy</h3><div className="mt-4 grid gap-4 sm:grid-cols-2"><label className="flex flex-col gap-2 text-sm">Trigger<select className={input} value={definition.entryPolicy?.trigger ?? "EVERY_MATCHING_CANDLE"} onChange={(e) => onChange({ ...definition, entryPolicy: { trigger: e.target.value as EntryTrigger, cooldownCandles: definition.entryPolicy?.cooldownCandles ?? 0 } })}><option value="ON_FALSE_TO_TRUE">Once per matching episode</option>{(guaranteesAtrSetup(definition.entry) || definition.entryPolicy?.trigger === "ONCE_PER_SETUP") && <option value="ONCE_PER_SETUP">Once per setup</option>}<option value="EVERY_MATCHING_CANDLE">Every matching candle</option></select></label><label className="flex flex-col gap-2 text-sm">Cooldown candles<input className={input} type="number" min={0} value={definition.entryPolicy?.cooldownCandles ?? 0} onChange={(e) => onChange({ ...definition, entryPolicy: { trigger: definition.entryPolicy?.trigger ?? "ON_FALSE_TO_TRUE", cooldownCandles: Math.max(0, Math.trunc(Number(e.target.value) || 0)) } })} /></label></div></section>
    {ruleSection("Entry conditions", "text-emerald-300", <StrategyRuleNode condition={definition.entry} root={definition.entry} path={[]} label="Entry root" onChange={(entry) => onChange({ ...definition, entry })} />)}
    {ruleSection("Exit conditions", "text-rose-300", <StrategyRuleNode condition={definition.exit} root={definition.exit} path={[]} label="Exit root" positionConditionsAllowed onChange={(exit) => onChange({ ...definition, exit })} />)}
    </>}
  </div>;
  const jsonPanel = <aside className={sideBySide ? "min-w-0 xl:sticky xl:top-4 xl:self-start" : "min-w-0"}><section className="rounded-2xl border border-cyan-900 bg-slate-900 p-4"><div className="mb-2 flex justify-between gap-3"><h3 className="font-semibold">Editable JSON</h3><span className="text-xs text-cyan-300">schema v1</span></div><textarea aria-label="Editable strategy JSON" spellCheck={false} value={json} onChange={(e) => onJsonChange(e.target.value)} className={`${input} min-h-80 resize-y font-mono text-xs leading-5 xl:min-h-[34rem]`} />{jsonError && <p role="alert" className="mt-2 text-xs text-rose-300">{jsonError}</p>}{issues.length > 0 && <div className="mt-3 space-y-1 text-xs text-rose-200">{issues.map((issue, index) => <p key={`${issue.path}-${index}`}><code>{issue.path}</code> — {issue.message}</p>)}</div>}</section></aside>;
  return <div className={sideBySide ? "grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(320px,40%)]" : "min-w-0 space-y-5"}>{form}{!hideJson && jsonPanel}</div>;
}

export function parseStrategyJson(value: string) {
  try { const parsed: unknown = JSON.parse(value); const validation = validateStrategyDefinition(parsed);
    return validation.ok ? { definition: validation.definition, error: "", issues: [] } : { definition: null, error: "The JSON is syntactically valid but is not a valid strategy.", issues: validation.issues };
  } catch { return { definition: null, error: "The JSON is not valid yet. Fix its syntax to update the visual builder.", issues: [] }; }
}
