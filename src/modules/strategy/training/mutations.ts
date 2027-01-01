import Big from "big.js";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "../domain/StrategyDefinition";

export const CANDIDATES_PER_ROUND = 20;
export const DEFAULT_TRAINING_ROUNDS = 100;
export const MAX_TRAINING_ROUNDS = 500;
export const DEFAULT_MUTATION_PARAMETERS = 4;
export const LEGACY_MUTATION_PARAMETERS = 3;
export const FRESH_CANDIDATES = 3;

export function validMutationParameters(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

// Every candidate in a job has the same rule structure. Normalize numeric
// values so equivalent decimal strings share an identity.
export function candidateKey(definition: StrategyDefinitionV1) {
  return JSON.stringify(trainingParameters(definition).map(field => field.value));
}

type Path = string[];
type Parameter = {
  key: string;
  path: Path;
  value: number;
  step: number;
  integer: boolean;
  indicator?: string;
  operator?: string;
};
const integerFields = new Set(["lookbackCandles", "breakoutLookbackCandles", "retestWindowCandles",
  "expiryCandles", "atrPeriod", "period", "cooldownCandles", "confirmationCandles", "count"]);

const indicatorSteps: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  EMA_SLOPE: { value: 0.05, period: 0, lookbackCandles: 1 },
  EMA_DEVIATION_PCT: { value: 0.05, period: 0 },
  RSI: { value: 2, period: 0 },
  POSITION_RETURN_PCT: { value: 0.2 },
};

export function trainingParameters(definition: StrategyDefinitionV1): Parameter[] {
  const fields: Parameter[] = [];
  function visit(value: unknown, path: Path, condition?: Record<string, unknown>) {
    const name = path.at(-1)!;
    const templateNumber = path[0] === "dynamicBreakout" && ["entryAtr", "stopAtr", "targetAtr"].includes(name);
    if (typeof value === "number" || (templateNumber && typeof value === "string")) {
      const integer = integerFields.has(name);
      const indicator = typeof condition?.indicator === "string" ? condition.indicator : undefined;
      const defaultStep = integer ? (name.toLowerCase().includes("lookback") ? 5 : 1) : 0.05;
      const step = (indicator ? indicatorSteps[indicator]?.[name] : undefined) ?? defaultStep;
      fields.push({ key: path.join("."), path, value: Number(value), step, integer, indicator,
        operator: typeof condition?.operator === "string" ? condition.operator : undefined,
      });
    } else if (value && typeof value === "object") {
      const node = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(node)) visit(child, [...path, key], node);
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

type RoundOptions = {
  mutationParameters: number;
  tested?: ReadonlySet<string>;
  onFreshFallback?: () => void;
};

function applyOffset(candidate: StrategyDefinitionV1, field: Parameter, step: number, offset: number) {
  const root = candidate as unknown as Record<string, unknown>;
  const target = field.path.slice(0, -1).reduce((item, key) => item[key] as Record<string, unknown>, root);
  const key = field.path.at(-1)!;
  const next = new Big(String(target[key])).plus(new Big(step).times(offset));
  target[key] = typeof target[key] === "string" ? next.toFixed() : next.toNumber();
}

export function roundCandidates(parent: StrategyDefinitionV1, steps: Record<string, number>, seed: number, round: number,
  options?: RoundOptions) {
  const random = seededRandom(seed ^ Math.imul(round + 1, 0x9e3779b9));
  const fields = trainingParameters(parent).filter(field => steps[field.key] > 0);
  const identity = options ? candidateKey : (candidate: StrategyDefinitionV1) => JSON.stringify(candidate);
  const seen = new Set(options?.tested);
  seen.add(identity(parent));
  const variants = round === 0 ? [parent] : [];
  const fresh: StrategyDefinitionV1[] = [];
  function accept(candidate: StrategyDefinitionV1, pool: StrategyDefinitionV1[]) {
    const key = identity(candidate);
    if (seen.has(key) || !validateStrategyDefinition(candidate).ok) return;
    seen.add(key);
    pool.push(candidate);
  }

  // Fresh candidates sample the whole step grid within ±30% of the parent,
  // independently for each enabled field.
  if (options) {
    const ranges = fields.map(field => {
      const bound = new Big(field.value).abs().times(0.3);
      const step = steps[field.key];
      const limit = bound.minus(bound.mod(step)).div(step).toNumber();
      return { field, limit: Math.min(2 ** 52 - 1, limit) };
    });
    for (let attempt = 0; fresh.length < FRESH_CANDIDATES && attempt < 1600; attempt++) {
      const candidate = structuredClone(parent);
      for (const { field, limit } of ranges) {
        const offset = Math.floor(random() * (2 * limit + 1)) - limit;
        if (offset) applyOffset(candidate, field, steps[field.key], offset);
      }
      accept(candidate, fresh);
    }
    if (fresh.length < FRESH_CANDIDATES) {
      // Replace the entire fresh group. Its unused candidates remain eligible
      // for normal mutation if they come up again.
      fresh.forEach(candidate => seen.delete(identity(candidate)));
      fresh.length = 0;
      options.onFreshFallback?.();
    }
  }

  for (let attempt = 0; variants.length + fresh.length < CANDIDATES_PER_ROUND && attempt < (options ? 6400 : 1600); attempt++) {
    const candidate = structuredClone(parent);
    const chosen = new Set<Parameter>();
    const count = 1 + Math.floor(random() * Math.min(fields.length, options?.mutationParameters ?? LEGACY_MUTATION_PARAMETERS));
    while (chosen.size < count) chosen.add(fields[Math.floor(random() * fields.length)]);
    const radius = Math.min(256, 1 + Math.floor(attempt / 30));
    for (const field of Array.from(chosen)) {
      const offset = (random() < 0.5 ? -1 : 1) * (1 + Math.floor(random() * radius));
      applyOffset(candidate, field, steps[field.key], offset);
    }
    accept(candidate, variants);
  }
  if (variants.length + fresh.length !== CANDIDATES_PER_ROUND)
    throw new Error("Could not generate 20 valid variants. Enable more parameters or change their steps.");
  return [...variants, ...fresh];
}
