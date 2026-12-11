import { evaluate, unaryTest, type FeelValue, type Scope } from './feel';
import type { DecisionTable } from './model';

export interface DecisionResult { value: FeelValue; matchedRules: string[] }

/** Evaluates a decision table like Zeebe: one output = the value, several outputs = a context; COLLECT = a list. */
export function evaluateDecision(table: DecisionTable, vars: Scope | Record<string, unknown>): DecisionResult {
  const inputs = table.inputs.map((i) => evaluate(i.expression, vars));
  const matched = table.rules.filter((r) => r.inputEntries.every((e, i) => unaryTest(e, inputs[i], vars)));
  const outputOf = (r: DecisionTable['rules'][number]): FeelValue => {
    const values = r.outputEntries.map((e) => (e === '' || e === '-' ? null : evaluate(e, vars)));
    if (table.outputs.length === 1) return values[0];
    return Object.fromEntries(table.outputs.map((o, i) => [o.name, values[i]]));
  };
  switch (table.hitPolicy) {
    case 'FIRST':
      return { value: matched.length ? outputOf(matched[0]) : null, matchedRules: matched.slice(0, 1).map((r) => r.id) };
    case 'UNIQUE':
      if (matched.length > 1) throw new Error(`Decision '${table.id}': ${matched.length} rules match, but the hit policy is UNIQUE`);
      return { value: matched.length ? outputOf(matched[0]) : null, matchedRules: matched.map((r) => r.id) };
    case 'ANY':
      return { value: matched.length ? outputOf(matched[0]) : null, matchedRules: matched.map((r) => r.id) };
    default:
      return { value: matched.map(outputOf), matchedRules: matched.map((r) => r.id) };
  }
}
