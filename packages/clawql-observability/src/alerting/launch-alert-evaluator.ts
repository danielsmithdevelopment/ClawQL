/**
 * T31 Step 2 — Deterministic Prometheus Exposition Parser & Launch Alert Rule Evaluator.
 *
 * Parses Prometheus text exposition format (from `/metrics` and `/api/metrics`)
 * and evaluates the PromQL expressions in `manifests/monitoring/alerts/clawql-launch-alerts.yaml`
 * across time-series snapshots (`before` -> `after` over a window, e.g. 5m) so
 * automated tests can prove every alert fires when triggered and stays silent when healthy.
 */

import { Effect } from "effect";

import type { ObservabilityAlertRule, ObservabilityAlertRulesFile } from "./service.js";

export type PrometheusSample = {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
};

export type AlertFiringResult = {
  readonly alert: string;
  readonly firing: boolean;
  readonly severity: string;
  readonly expr: string;
  readonly forDuration: string;
  readonly summary: string;
  readonly description: string;
  readonly runbookPath: string;
  readonly runbookUrl: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number | null;
};

/**
 * Parse Prometheus text exposition into typed samples.
 */
export function parsePrometheusExposition(text: string): PrometheusSample[] {
  const samples: PrometheusSample[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|NaN|\+Inf|-Inf)/.exec(
        line
      );
    if (!match) continue;
    const name = match[1]!;
    const rawLabels = match[2] ?? "";
    const rawValue = match[3]!;
    const value =
      rawValue === "+Inf"
        ? Number.POSITIVE_INFINITY
        : rawValue === "-Inf"
          ? Number.NEGATIVE_INFINITY
          : Number(rawValue);
    if (Number.isNaN(value)) continue;

    const labels: Record<string, string> = {};
    if (rawLabels) {
      const labelRe = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
      let lm: RegExpExecArray | null;
      while ((lm = labelRe.exec(rawLabels))) {
        labels[lm[1]!] = lm[2]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
    }
    samples.push({ name, labels, value });
  }
  return samples;
}

type LabelMatcher = {
  readonly key: string;
  readonly op: "=" | "!=" | "=~" | "!~";
  readonly value: string;
};

type ParsedSelector = {
  readonly name: string;
  readonly matchers: readonly LabelMatcher[];
};

function parseSelector(raw: string): ParsedSelector | null {
  const trimmed = raw.trim();
  const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?$/.exec(trimmed);
  if (!match) return null;
  const name = match[1]!;
  const matchers: LabelMatcher[] = [];
  const rawBody = match[2] ?? "";
  if (rawBody) {
    const matcherRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:\\.|[^"\\])*)"/g;
    let m: RegExpExecArray | null;
    while ((m = matcherRe.exec(rawBody))) {
      matchers.push({
        key: m[1]!,
        op: m[2] as LabelMatcher["op"],
        value: m[3]!,
      });
    }
  }
  return { name, matchers };
}

function matchesSelector(sample: PrometheusSample, selector: ParsedSelector): boolean {
  if (sample.name !== selector.name) return false;
  for (const m of selector.matchers) {
    const actual = sample.labels[m.key] ?? "";
    if (m.op === "=" && actual !== m.value) return false;
    if (m.op === "!=" && actual === m.value) return false;
    if (m.op === "=~" && !new RegExp(`^(?:${m.value})$`).test(actual)) return false;
    if (m.op === "!~" && new RegExp(`^(?:${m.value})$`).test(actual)) return false;
  }
  return true;
}

function seriesKey(sample: PrometheusSample): string {
  const pairs = Object.entries(sample.labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  return `${sample.name}{${pairs}}`;
}

function parseWindowSeconds(raw: string): number {
  const match = /^(\d+)([smhd])$/.exec(raw.trim());
  if (!match) return 300;
  const n = Number(match[1]!);
  const unit = match[2]!;
  if (unit === "s") return n;
  if (unit === "m") return n * 60;
  if (unit === "h") return n * 3600;
  if (unit === "d") return n * 86400;
  return 300;
}

function filterSeries(
  samples: readonly PrometheusSample[],
  selectorStr: string
): PrometheusSample[] {
  const selector = parseSelector(selectorStr);
  if (!selector) return [];
  return samples.filter((s) => matchesSelector(s, selector));
}

function evaluateCounterIncrease(
  before: readonly PrometheusSample[],
  after: readonly PrometheusSample[],
  selectorStr: string
): number {
  const beforeMap = new Map<string, number>();
  for (const s of filterSeries(before, selectorStr)) {
    beforeMap.set(seriesKey(s), s.value);
  }
  let total = 0;
  for (const s of filterSeries(after, selectorStr)) {
    const prev = beforeMap.get(seriesKey(s)) ?? 0;
    const delta = s.value >= prev ? s.value - prev : s.value;
    total += delta;
  }
  return total;
}

function evaluateNumericClause(
  expr: string,
  before: readonly PrometheusSample[],
  after: readonly PrometheusSample[],
  windowSeconds: number
): number[] {
  const trimmed = expr.trim();

  // Strip balanced outer parentheses
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < trimmed.length - 1; i += 1) {
      if (trimmed[i] === "(") depth += 1;
      else if (trimmed[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (wrapsWhole) {
      return evaluateNumericClause(trimmed.slice(1, -1), before, after, windowSeconds);
    }
  }

  // Ratio with clamp_min: `A / clamp_min(B, eps)`
  const ratioMatch = /^(.+?)\s*\/\s*clamp_min\((.+),\s*([0-9eE.+-]+)\)$/.exec(trimmed);
  if (ratioMatch) {
    const num = evaluateNumericClause(ratioMatch[1]!, before, after, windowSeconds)[0] ?? 0;
    const den = evaluateNumericClause(ratioMatch[2]!, before, after, windowSeconds)[0] ?? 0;
    const floor = Number(ratioMatch[3]!);
    return [num / Math.max(den, floor)];
  }

  // sum(rate(metric{...}[5m]))
  const sumRateMatch = /^sum\(rate\((.+)\[(\d+[smhd])\]\)\)$/.exec(trimmed);
  if (sumRateMatch) {
    const inc = evaluateCounterIncrease(before, after, sumRateMatch[1]!);
    const win = windowSeconds > 0 ? windowSeconds : parseWindowSeconds(sumRateMatch[2]!);
    return [inc / win];
  }

  // sum(increase(metric{...}[5m]))
  const sumIncreaseMatch = /^sum\(increase\((.+)\[(\d+[smhd])\]\)\)$/.exec(trimmed);
  if (sumIncreaseMatch) {
    return [evaluateCounterIncrease(before, after, sumIncreaseMatch[1]!)];
  }

  // min by (label) (metric{...}) / max by (label) (metric{...})
  const aggByMatch = /^(min|max)\s+by\s*\(([a-zA-Z_][a-zA-Z0-9_]*)\)\s*\((.+)\)$/.exec(trimmed);
  if (aggByMatch) {
    const op = aggByMatch[1]!;
    const groupLabel = aggByMatch[2]!;
    const matched = filterSeries(after, aggByMatch[3]!);
    const grouped = new Map<string, number>();
    for (const s of matched) {
      const key = s.labels[groupLabel] ?? "";
      const prev = grouped.get(key);
      if (prev === undefined) grouped.set(key, s.value);
      else grouped.set(key, op === "min" ? Math.min(prev, s.value) : Math.max(prev, s.value));
    }
    return [...grouped.values()];
  }

  // min(metric{...}) / max(metric{...}) / sum(metric{...})
  const aggMatch = /^(min|max|sum)\((.+)\)$/.exec(trimmed);
  if (aggMatch) {
    const op = aggMatch[1]!;
    const matched = filterSeries(after, aggMatch[2]!);
    if (matched.length === 0) return [];
    if (op === "sum") return [matched.reduce((acc, s) => acc + s.value, 0)];
    if (op === "min") return [Math.min(...matched.map((s) => s.value))];
    return [Math.max(...matched.map((s) => s.value))];
  }

  // Bare instant vector selector
  const matched = filterSeries(after, trimmed);
  return matched.map((s) => s.value);
}

function compareValues(
  values: readonly number[],
  op: string,
  threshold: number
): {
  readonly firing: boolean;
  readonly matchedValue: number | null;
} {
  for (const v of values) {
    const ok =
      (op === "==" && v === threshold) ||
      (op === "!=" && v !== threshold) ||
      (op === ">" && v > threshold) ||
      (op === ">=" && v >= threshold) ||
      (op === "<" && v < threshold) ||
      (op === "<=" && v <= threshold);
    if (ok) return { firing: true, matchedValue: v };
  }
  return { firing: false, matchedValue: values[0] ?? null };
}

function evaluateSingleCondition(
  clause: string,
  before: readonly PrometheusSample[],
  after: readonly PrometheusSample[],
  windowSeconds: number
): { readonly firing: boolean; readonly value: number | null } {
  const trimmed = clause.trim();
  const absentMatch = /^absent\((.+)\)$/.exec(trimmed);
  if (absentMatch) {
    const matched = filterSeries(after, absentMatch[1]!);
    return {
      firing: matched.length === 0,
      value: matched.length === 0 ? 1 : null,
    };
  }
  const cmpMatch = /^(.+?)\s*(==|!=|>=|<=|>|<)\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(
    trimmed
  );
  if (!cmpMatch) {
    throw new Error(`Unsupported PromQL comparison clause: ${clause}`);
  }
  const lhsValues = evaluateNumericClause(cmpMatch[1]!, before, after, windowSeconds);
  const threshold = Number(cmpMatch[3]!);
  const result = compareValues(lhsValues, cmpMatch[2]!, threshold);
  return { firing: result.firing, value: result.matchedValue };
}

/**
 * Evaluate one Prometheus alert rule against `before` and `after` scrapes.
 */
export function evaluateLaunchAlertRule(input: {
  readonly rule: ObservabilityAlertRule;
  readonly beforeSamples: readonly PrometheusSample[];
  readonly afterSamples: readonly PrometheusSample[];
  readonly windowSeconds?: number;
}): AlertFiringResult {
  const windowSeconds = input.windowSeconds ?? 300;
  const clauses = input.rule.expr.split(/\s+or\s+/);
  let firing = false;
  let value: number | null = null;
  for (const clause of clauses) {
    const res = evaluateSingleCondition(
      clause,
      input.beforeSamples,
      input.afterSamples,
      windowSeconds
    );
    if (res.firing) {
      firing = true;
      value = res.value;
      break;
    }
    if (value === null && res.value !== null) {
      value = res.value;
    }
  }

  return {
    alert: input.rule.alert,
    firing,
    severity: input.rule.labels?.severity ?? "warning",
    expr: input.rule.expr,
    forDuration: input.rule.for ?? "0m",
    summary: input.rule.annotations?.summary ?? input.rule.alert,
    description: input.rule.annotations?.description ?? "",
    runbookPath: input.rule.annotations?.runbook_path ?? "",
    runbookUrl: input.rule.annotations?.runbook_url ?? "",
    labels: input.rule.labels ?? {},
    value,
  };
}

/**
 * Evaluate every rule in a parsed launch alert rules file against Prometheus text exposition.
 */
export function evaluateLaunchAlertsEffect(input: {
  readonly rulesFile: ObservabilityAlertRulesFile;
  readonly beforeMetricsText: string;
  readonly afterMetricsText: string;
  readonly windowSeconds?: number;
}): Effect.Effect<readonly AlertFiringResult[]> {
  return Effect.sync(() => {
    const beforeSamples = parsePrometheusExposition(input.beforeMetricsText);
    const afterSamples = parsePrometheusExposition(input.afterMetricsText);
    const results: AlertFiringResult[] = [];
    for (const group of input.rulesFile.groups) {
      for (const rule of group.rules) {
        results.push(
          evaluateLaunchAlertRule({
            rule,
            beforeSamples,
            afterSamples,
            windowSeconds: input.windowSeconds,
          })
        );
      }
    }
    return results;
  });
}
