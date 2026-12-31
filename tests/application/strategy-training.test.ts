import assert from "node:assert/strict";
import test from "node:test";
import { defaultDynamicBreakout } from "@/src/modules/strategy/domain/DynamicBreakoutRetest";
import { validateStrategyDefinition, type StrategyDefinitionV1 } from "@/src/modules/strategy/domain/StrategyDefinition";
import { candidateKey, roundCandidates, trainingParameters, validMutationSteps } from "@/src/modules/strategy/training/mutations";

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
