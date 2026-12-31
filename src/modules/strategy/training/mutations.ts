import Big from "big.js";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "../domain/StrategyDefinition";

export const CANDIDATES_PER_ROUND = 20;
export const DEFAULT_TRAINING_ROUNDS = 100;
export const MAX_TRAINING_ROUNDS = 500;

type Path = string[];
type Parameter = { key: string; path: Path; value: number; step: number; integer: boolean };
const integerFields = new Set(["lookbackCandles", "breakoutLookbackCandles", "retestWindowCandles",
  "expiryCandles", "atrPeriod", "period", "cooldownCandles", "confirmationCandles", "count"]);

export function trainingParameters(definition: StrategyDefinitionV1): Parameter[] {
  const fields: Parameter[] = [];
  function visit(value: unknown, path: Path) {
    const name = path.at(-1)!;
    const templateNumber = path[0] === "dynamicBreakout" && ["entryAtr", "stopAtr", "targetAtr"].includes(name);
    if (typeof value === "number" || (templateNumber && typeof value === "string")) {
      const integer = integerFields.has(name);
      fields.push({ key: path.join("."), path, value: Number(value), step: integer ?
        (name.toLowerCase().includes("lookback") ? 5 : 1) : 0.05, integer });
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
    }
  }
  if (definition.dynamicBreakout) visit(definition.dynamicBreakout, ["dynamicBreakout"]);
  else if (!definition.breakoutRetest) {
    visit(definition.entry, ["entry"]);
    visit(definition.exit, ["exit"]);
    if (definition.entryPolicy) visit(definition.entryPolicy, ["entryPolicy"]);
  }
  return fields;
}

export function validMutationSteps(base: StrategyDefinitionV1, raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const fields = new Map(trainingParameters(base).map(field => [field.key, field]));
  const steps = Object.entries(raw);
  if (!steps.length || steps.some(([key, step]) => {
    const field = fields.get(key);
    return !field || typeof step !== "number" || !Number.isFinite(step) || step < 0 ||
      (step > 0 && step < 0.00000001) || (field.integer && !Number.isSafeInteger(step));
  }) || steps.every(([, step]) => step === 0)) return null;
  return Object.fromEntries(steps);
}

function seededRandom(seed: number) {
  let state = seed | 0;
  return () => {
    state = Math.imul(1664525, state) + 1013904223 | 0;
    return (state >>> 0) / 4294967296;
  };
}

export function roundCandidates(parent: StrategyDefinitionV1, steps: Record<string, number>, seed: number, round: number) {
  const random = seededRandom(seed ^ Math.imul(round + 1, 0x9e3779b9));
  const fields = trainingParameters(parent).filter(field => steps[field.key] > 0);
  const variants = round === 0 ? [parent] : [];
  const seen = new Set([JSON.stringify(parent)]);
  for (let attempt = 0; variants.length < CANDIDATES_PER_ROUND && attempt < 1600; attempt++) {
    const candidate = structuredClone(parent);
    const chosen = new Set<Parameter>();
    const count = 1 + Math.floor(random() * Math.min(fields.length, 3));
    while (chosen.size < count) chosen.add(fields[Math.floor(random() * fields.length)]);
    const radius = Math.min(256, 1 + Math.floor(attempt / 30));
    for (const field of Array.from(chosen)) {
      const root = candidate as unknown as Record<string, unknown>;
      const target = field.path.slice(0, -1).reduce((item, key) => item[key] as Record<string, unknown>, root);
      const key = field.path.at(-1)!;
      const offset = (random() < 0.5 ? -1 : 1) * (1 + Math.floor(random() * radius));
      const next = new Big(String(target[key])).plus(new Big(steps[field.key]).times(offset));
      target[key] = typeof target[key] === "string" ? next.toFixed() : next.toNumber();
    }
    const identity = JSON.stringify(candidate);
    if (seen.has(identity) || !validateStrategyDefinition(candidate).ok) continue;
    seen.add(identity);
    variants.push(candidate);
  }
  if (variants.length !== CANDIDATES_PER_ROUND)
    throw new Error("Could not generate 20 valid variants. Enable more parameters or change their steps.");
  return variants;
}
