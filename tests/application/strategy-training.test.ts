import assert from "node:assert/strict";
import test from "node:test";
import { defaultDynamicBreakout } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "@/src/modules/strategy/domain/StrategyDefinition";
import { candidateKey, DEFAULT_MUTATION_PARAMETERS, roundCandidates, trainingParameters, validMutationSteps } from "@/src/modules/strategy/training/mutations";

test("training generates reproducible distinct valid variants on the selected parameter grid", () => {
  const rule = { indicator: "RSI", period: 14, operator: "GT", value: 30 } as const;
  const definition: StrategyDefinitionV1 = { schemaVersion: 1, name: "Template",
    entry: rule, exit: rule, dynamicBreakout: defaultDynamicBreakout };
  const fields = trainingParameters(definition);
  assert.equal(fields.find(field => field.key === "dynamicBreakout.lookbackCandles")?.step, 5);
  assert.ok(!fields.some(field => field.key.startsWith("entry.")));
  const steps = validMutationSteps(definition, {
    "dynamicBreakout.lookbackCandles": 5, "dynamicBreakout.entryAtr": 0.05,
  })!;
  assert.ok(steps);
  assert.equal(validMutationSteps(definition, { "dynamicBreakout.lookbackCandles": 0.5 }), null);
  const variants = roundCandidates(definition, steps, 137, 0);
  assert.deepEqual(variants, roundCandidates(definition, steps, 137, 0));
  assert.equal(variants.length, 20);
  assert.equal(new Set(variants.map(item => JSON.stringify(item))).size, 20);
  assert.deepEqual(variants[0], definition);
  for (const candidate of variants) {
    assert.equal(validateStrategyDefinition(candidate).ok, true);
    assert.ok((candidate.dynamicBreakout!.lookbackCandles - defaultDynamicBreakout.lookbackCandles) % 5 === 0);
    const change = (Number(candidate.dynamicBreakout!.entryAtr) - Number(defaultDynamicBreakout.entryAtr)) / 0.05;
    assert.ok(Math.abs(change - Math.round(change)) < 1e-8);
  }
  assert.equal(definition.dynamicBreakout!.lookbackCandles, 96);
});

test("fresh candidates stay within the parent band and no later round repeats a parameter combination", () => {
  const rule = { indicator: "RSI", period: 14, operator: "GT", value: 30 } as const;
  const parent: StrategyDefinitionV1 = { schemaVersion: 1, name: "Template",
    entry: rule, exit: rule, dynamicBreakout: defaultDynamicBreakout };
  const fields = trainingParameters(parent);
  const steps = Object.fromEntries(fields.map(field => [field.key, field.step]));
  steps["dynamicBreakout.atrPeriod"] = 0;
  const tested = new Set<string>();
  for (let round = 0; round < 4; round++) {
    const variants = roundCandidates(parent, steps, 137, round, { mutationParameters: 1, tested });
    assert.equal(variants.length, 20);
    for (const [index, candidate] of Array.from(variants.entries())) {
      assert.equal(validateStrategyDefinition(candidate).ok, true);
      const key = candidateKey(candidate);
      assert.ok(!tested.has(key));
      tested.add(key);
      const values = trainingParameters(candidate);
      const changed = values.filter((field, i) => field.value !== fields[i].value);
      assert.ok(changed.every(field => steps[field.key] > 0));
      if (index >= 17) {
        for (const [i, field] of Array.from(values.entries())) {
          assert.ok(Math.abs(field.value - fields[i].value) <= 0.3 * Math.abs(fields[i].value) + 1e-10);
        }
      } else {
        assert.ok(changed.length <= 1);
      }
    }
  }
});

test("EMA100 RSI pullback exposes the numeric fields of each entry and exit rule", () => {
  const definition: StrategyDefinitionV1 = {
    schemaVersion: 1,
    name: "Bullish EMA100 RSI Pullback",
    entry: { all: [
      { indicator: "MARKET_REGIME", value: "BULLISH" },
      { indicator: "EMA_SLOPE", period: 100, operator: "GT", value: 0, lookbackCandles: 12 },
      { indicator: "EMA_DEVIATION_PCT", period: 100, operator: "GT", value: 0 },
      { indicator: "EMA_DEVIATION_PCT", period: 100, operator: "LTE", value: 2 },
      { indicator: "RSI", period: 14, operator: "LT", value: 45 },
    ] },
    exit: { any: [
      { indicator: "POSITION_RETURN_PCT", operator: "GTE", value: 4 },
      { indicator: "POSITION_RETURN_PCT", operator: "LTE", value: -2 },
      { indicator: "MARKET_REGIME", value: "BEARISH" },
    ] },
    entryPolicy: { trigger: "ON_FALSE_TO_TRUE" },
  };
  assert.equal(validateStrategyDefinition(definition).ok, true);
  const fields = trainingParameters(definition);
  assert.deepEqual(Object.fromEntries(fields.map(field => [field.key, field.value])), {
    "entry.all.1.period": 100,
    "entry.all.1.value": 0,
    "entry.all.1.lookbackCandles": 12,
    "entry.all.2.period": 100,
    "entry.all.2.value": 0,
    "entry.all.3.period": 100,
    "entry.all.3.value": 2,
    "entry.all.4.period": 14,
    "entry.all.4.value": 45,
    "exit.any.0.value": 4,
    "exit.any.1.value": -2,
  });
  assert.equal(fields.find(field => field.key === "entry.all.2.value")?.operator, "GT");
  assert.equal(fields.find(field => field.key === "entry.all.3.value")?.operator, "LTE");
  assert.equal(fields.find(field => field.key === "entry.all.4.value")?.indicator, "RSI");
  const steps = Object.fromEntries(fields.map(field => [field.key, field.step]));
  assert.deepEqual(steps, {
    "entry.all.1.period": 0, "entry.all.1.value": 0.05, "entry.all.1.lookbackCandles": 1,
    "entry.all.2.period": 0, "entry.all.2.value": 0.05,
    "entry.all.3.period": 0, "entry.all.3.value": 0.05,
    "entry.all.4.period": 0, "entry.all.4.value": 2,
    "exit.any.0.value": 0.2, "exit.any.1.value": 0.2,
  });
  assert.equal(DEFAULT_MUTATION_PARAMETERS, 4);
  assert.equal(roundCandidates(definition, steps, 137, 0, { mutationParameters: DEFAULT_MUTATION_PARAMETERS }).length, 20);
});

test("fills all three fresh slots with regular mutations when the fresh range is exhausted", () => {
  const definition: StrategyDefinitionV1 = {
    schemaVersion: 1, name: "Narrow fresh range",
    entry: { indicator: "RSI", period: 14, value: 45, operator: "LT" },
    exit: { indicator: "POSITION_RETURN_PCT", value: 1, operator: "GTE" },
  };
  const steps = { "exit.value": 0.2 };
  const tested = new Set([candidateKey(definition)]);
  let warnings = 0;
  const variants = roundCandidates(definition, steps, 137, 1, {
    mutationParameters: 1, tested, onFreshFallback: () => { warnings++; },
  });
  assert.equal(warnings, 1);
  assert.equal(variants.length, 20);
  assert.equal(new Set(variants.map(candidateKey)).size, 20);
  assert.ok(variants.every(candidate => !tested.has(candidateKey(candidate)) && validateStrategyDefinition(candidate).ok));
});
