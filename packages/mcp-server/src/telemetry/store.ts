import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  JsStallEvent,
  JsMonitorTick,
  PerfBudget,
  PerfMarkEvent,
  RenderEvent,
  TelemetryBatch,
} from "@ismkerem/react-native-perf-mcp-shared";

const MAX_EVENTS = 5000;
const MAX_SNAPSHOTS = 100;

const DEFAULT_PERF_BUDGET = {
  maxAvgRenderMs: 16.6,
  maxStallMs: 50,
  maxRenderRegressionPercent: 10,
  maxDurationRegressionPercent: 10,
} as const;

export interface TelemetryStoreOptions {
  persistPath?: string;
}

export interface ComponentStats {
  componentName: string;
  renderCount: number;
  mountCount: number;
  updateCount: number;
  nestedUpdateCount: number;
  totalDurationMs: number;
  avgDurationMs: number;
  avgUpdateDurationMs: number | null;
  maxDurationMs: number;
  brokenMemoCount: number;
  memoWasteMs: number;
  memoBustedProps: { prop: string; count: number }[];
  topChangedProps: { prop: string; count: number }[];
}

export interface PerfMarkStats {
  name: string;
  count: number;
  avgDurationMs: number;
  p95DurationMs: number;
  maxDurationMs: number;
}

interface EventSource { sessionId: string; appName?: string }

export interface TelemetrySummary {
  sources?: EventSource[];
  stallDetectionThresholdMs?: number;
  capturedAt: number;
  interactionName?: string;
  interactions: string[];
  totalRenderEvents: number;
  totalStallEvents: number;
  totalMarkEvents: number;
  maxStallMs: number;
  totalStallMs: number;
  totalBrokenMemoCount: number;
  totalMemoWasteMs: number;
  components: ComponentStats[];
  marks: PerfMarkStats[];
}

export interface PerfSnapshot {
  name: string;
  summary: TelemetrySummary;
}

export interface BudgetCheck {
  metric: string;
  actual: number | null;
  threshold: number;
  passed: boolean;
  message: string;
}

export interface PerfBudgetResult {
  status: "PASS" | "FAIL" | "INSUFFICIENT_DATA";
  checks: BudgetCheck[];
  violations: string[];
  recommendations: string[];
}

interface ComponentDiff {
  componentName: string;
  beforeRenders: number;
  afterRenders: number;
  renderDelta: number;
  renderChangePercent: number | null;
  beforeTotalMs: number;
  afterTotalMs: number;
  totalMsDelta: number;
  totalMsChangePercent: number | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentChange(before: number, after: number): number | null {
  if (before === 0) return after === 0 ? 0 : null;
  return round2(((after - before) / before) * 100);
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return round2(sorted[mid] ?? 0);
  }
  return round2(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );
  return round2(sorted[index] ?? 0);
}

function aggregateSummariesMedian(summaries: TelemetrySummary[]): TelemetrySummary {
  const interactionsSet = new Set<string>();
  const allComponents = new Set<string>();
  const allMarks = new Set<string>();
  let commonInteraction = summaries[0]?.interactionName;
  for (const s of summaries) {
    if (s.interactionName !== commonInteraction) {
      commonInteraction = undefined;
    }
    for (const i of s.interactions) interactionsSet.add(i);
    for (const c of s.components) allComponents.add(c.componentName);
    for (const m of s.marks ?? []) allMarks.add(m.name);
  }

  const components: ComponentStats[] = [...allComponents].map((name) => {
    const entries = summaries.map((s) =>
      s.components.find((c) => c.componentName === name),
    );
    const updateAvgs = entries
      .map((e) => e?.avgUpdateDurationMs)
      .filter((v): v is number => v !== null && v !== undefined);
    const bustedCounts = new Map<string, number>();
    const changedCounts = new Map<string, number>();
    for (const e of entries) {
      for (const p of e?.memoBustedProps ?? []) {
        bustedCounts.set(p.prop, (bustedCounts.get(p.prop) ?? 0) + p.count);
      }
      for (const p of e?.topChangedProps ?? []) {
        changedCounts.set(p.prop, (changedCounts.get(p.prop) ?? 0) + p.count);
      }
    }

    return {
      componentName: name,
      renderCount: median(entries.map((e) => e?.renderCount ?? 0)),
      mountCount: median(entries.map((e) => e?.mountCount ?? 0)),
      updateCount: median(entries.map((e) => e?.updateCount ?? 0)),
      nestedUpdateCount: median(entries.map((e) => e?.nestedUpdateCount ?? 0)),
      totalDurationMs: median(entries.map((e) => e?.totalDurationMs ?? 0)),
      avgDurationMs: median(entries.map((e) => e?.avgDurationMs ?? 0)),
      avgUpdateDurationMs: updateAvgs.length > 0 ? median(updateAvgs) : null,
      maxDurationMs: median(entries.map((e) => e?.maxDurationMs ?? 0)),
      brokenMemoCount: median(entries.map((e) => e?.brokenMemoCount ?? 0)),
      memoWasteMs: median(entries.map((e) => e?.memoWasteMs ?? 0)),
      memoBustedProps: [...bustedCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([prop, count]) => ({ prop, count })),
      topChangedProps: [...changedCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([prop, count]) => ({ prop, count })),
    };
  });

  components.sort((a, b) => b.totalDurationMs - a.totalDurationMs);

  const marks: PerfMarkStats[] = [...allMarks].map((name) => {
    const entries = summaries.map((s) => (s.marks ?? []).find((m) => m.name === name));
    return {
      name,
      count: median(entries.map((e) => e?.count ?? 0)),
      avgDurationMs: median(entries.map((e) => e?.avgDurationMs ?? 0)),
      p95DurationMs: median(entries.map((e) => e?.p95DurationMs ?? 0)),
      maxDurationMs: median(entries.map((e) => e?.maxDurationMs ?? 0)),
    };
  });

  return {
    capturedAt: Date.now(),
    ...(commonInteraction ? { interactionName: commonInteraction } : {}),
    interactions: [...interactionsSet],
    totalRenderEvents: median(summaries.map((s) => s.totalRenderEvents)),
    stallDetectionThresholdMs: Math.max(...summaries.map(s => s.stallDetectionThresholdMs ?? 0)) || undefined,
    totalStallEvents: median(summaries.map((s) => s.totalStallEvents)),
    totalMarkEvents: median(summaries.map((s) => s.totalMarkEvents ?? 0)),
    maxStallMs: median(summaries.map((s) => s.maxStallMs)),
    totalStallMs: median(summaries.map((s) => s.totalStallMs)),
    totalBrokenMemoCount: median(
      summaries.map((s) => s.totalBrokenMemoCount ?? 0),
    ),
    totalMemoWasteMs: median(summaries.map((s) => s.totalMemoWasteMs ?? 0)),
    components,
    marks,
  };
}

function buildComponentDiffs(
  before: TelemetrySummary,
  after: TelemetrySummary,
): ComponentDiff[] {
  const beforeMap = new Map(before.components.map((c) => [c.componentName, c]));
  const afterMap = new Map(after.components.map((c) => [c.componentName, c]));
  const allNames = new Set([...beforeMap.keys(), ...afterMap.keys()]);

  const diffs: ComponentDiff[] = [...allNames].map((componentName) => {
    const b = beforeMap.get(componentName);
    const a = afterMap.get(componentName);
    const beforeRenders = b?.renderCount ?? 0;
    const afterRenders = a?.renderCount ?? 0;
    const beforeTotalMs = b?.totalDurationMs ?? 0;
    const afterTotalMs = a?.totalDurationMs ?? 0;

    return {
      componentName,
      beforeRenders,
      afterRenders,
      renderDelta: round2(afterRenders - beforeRenders),
      renderChangePercent: percentChange(beforeRenders, afterRenders),
      beforeTotalMs,
      afterTotalMs,
      totalMsDelta: round2(afterTotalMs - beforeTotalMs),
      totalMsChangePercent: percentChange(beforeTotalMs, afterTotalMs),
    };
  });

  diffs.sort((a, b) => Math.abs(b.totalMsDelta) - Math.abs(a.totalMsDelta));
  return diffs;
}

function renderRecommendations(after: TelemetrySummary) {
  const recommendations = new Set<string>();
  const brokenMemo = after.components
    .filter((c) => (c.brokenMemoCount ?? 0) > 0)
    .sort((a, b) => (b.brokenMemoCount ?? 0) - (a.brokenMemoCount ?? 0))[0];
  if (brokenMemo) {
    recommendations.add(
      `${brokenMemo.componentName} is marked memoized but had ${brokenMemo.brokenMemoCount} update(s) with unchanged props (${brokenMemo.memoWasteMs}ms wasted). Check context reads, internal state updates, or remove ineffective memoization.`,
    );
  }

  const bustedMemo = after.components
    .filter((c) => (c.memoBustedProps?.length ?? 0) > 0)
    .sort((a, b) => b.renderCount - a.renderCount)[0];
  if (bustedMemo) {
    recommendations.add(
      `${bustedMemo.componentName} memoization was invalidated by prop changes: ${bustedMemo.memoBustedProps.map((p) => `${p.prop}(${p.count})`).join(", ")}.`,
    );
  }

  const nestedCount = after.components.reduce(
    (sum, c) => sum + c.nestedUpdateCount,
    0,
  );
  if (nestedCount > 0) {
    recommendations.add(
      `Detected ${nestedCount} nested-update render(s). Inspect useEffect chains that call setState synchronously after commit.`,
    );
  }

  return recommendations;
}

function evaluatePerfBudget(
  before: TelemetrySummary,
  after: TelemetrySummary,
  componentDiffs: ComponentDiff[],
  overallRenderChangePercent: number | null,
  overallDurationChangePercent: number | null,
  budget?: PerfBudget,
): PerfBudgetResult {
  const effective = {
    maxAvgRenderMs: budget?.maxAvgRenderMs ?? DEFAULT_PERF_BUDGET.maxAvgRenderMs,
    maxStallMs: budget?.maxStallMs ?? DEFAULT_PERF_BUDGET.maxStallMs,
    maxRenderRegressionPercent:
      budget?.maxRenderRegressionPercent ??
      DEFAULT_PERF_BUDGET.maxRenderRegressionPercent,
    maxDurationRegressionPercent:
      budget?.maxDurationRegressionPercent ??
      DEFAULT_PERF_BUDGET.maxDurationRegressionPercent,
    maxTotalRenders: budget?.maxTotalRenders,
  };

  const checks: BudgetCheck[] = [];
  const recommendations = renderRecommendations(after);

  const updateComponents = after.components.filter(
    (c) => c.avgUpdateDurationMs !== null,
  );
  const usingUpdates = updateComponents.length > 0;
  const slowestComponent = usingUpdates
    ? [...updateComponents].sort(
        (a, b) => (b.avgUpdateDurationMs ?? 0) - (a.avgUpdateDurationMs ?? 0),
      )[0]
    : [...after.components].sort(
        (a, b) => b.avgDurationMs - a.avgDurationMs,
      )[0];
  const worstAvgRenderMs = usingUpdates
    ? (slowestComponent?.avgUpdateDurationMs ?? 0)
    : (slowestComponent?.avgDurationMs ?? 0);
  const avgScope = usingUpdates ? "update" : "render";
  const avgPassed = worstAvgRenderMs <= effective.maxAvgRenderMs;
  checks.push({
    metric: "maxAvgRenderMs",
    actual: round2(worstAvgRenderMs),
    threshold: effective.maxAvgRenderMs,
    passed: avgPassed,
    message: avgPassed
      ? `Worst avg ${avgScope} (${round2(worstAvgRenderMs)}ms) is within ${effective.maxAvgRenderMs}ms frame budget.`
      : `${slowestComponent?.componentName} avg ${avgScope} (${round2(worstAvgRenderMs)}ms) exceeds ${effective.maxAvgRenderMs}ms budget.`,
  });
  if (!avgPassed && slowestComponent) {
    const propsHint =
      slowestComponent.topChangedProps.length > 0
        ? ` Top changed props: ${slowestComponent.topChangedProps.map((p) => p.prop).join(", ")}.`
        : "";
    recommendations.add(
      `Profile ${slowestComponent.componentName} (avg ${avgScope} ${round2(worstAvgRenderMs)}ms) to reduce per-render work or stabilize props.${propsHint}`,
    );
  }

  const stallPassed = after.maxStallMs <= effective.maxStallMs;
  checks.push({
    metric: "maxStallMs",
    actual: after.maxStallMs,
    threshold: effective.maxStallMs,
    passed: stallPassed,
    message: stallPassed
      ? `Max JS stall (${after.maxStallMs}ms) is within ${effective.maxStallMs}ms threshold.`
      : `Max JS stall (${after.maxStallMs}ms) exceeds ${effective.maxStallMs}ms threshold.`,
  });
  if (!stallPassed) {
    recommendations.add(
      `JS thread stalled for ${after.maxStallMs}ms. Check synchronous heavy work, JSON parsing, or long list updates on the JS thread.`,
    );
  }

  const renderRegressedFromZero =
    before.totalRenderEvents === 0 && after.totalRenderEvents > 0;
  const renderRegPassed =
    !renderRegressedFromZero &&
    (overallRenderChangePercent === null ||
      overallRenderChangePercent <= effective.maxRenderRegressionPercent);
  checks.push({
    metric: "maxRenderRegressionPercent",
    actual: overallRenderChangePercent,
    threshold: effective.maxRenderRegressionPercent,
    passed: renderRegPassed,
    message: renderRegressedFromZero
      ? `Total render count regressed from 0 baseline renders to ${after.totalRenderEvents}.`
      : renderRegPassed
        ? `Total render count change (${overallRenderChangePercent ?? 0}%) is within +${effective.maxRenderRegressionPercent}% limit.`
        : `Total render count regressed by +${overallRenderChangePercent}% (limit: +${effective.maxRenderRegressionPercent}%).`,
  });
  if (!renderRegPassed) {
    const regressed = componentDiffs
      .filter((c) => c.renderDelta > 0)
      .sort((a, b) => b.renderDelta - a.renderDelta)[0];
    if (regressed) {
      recommendations.add(
        `${regressed.componentName} rendered +${regressed.renderDelta} more times than baseline. Check inline props, context value identity, or broad store selectors.`,
      );
    }
  }

  const beforeTotalRenderMs = before.components.reduce(
    (sum, c) => sum + c.totalDurationMs,
    0,
  );
  const afterTotalRenderMs = after.components.reduce(
    (sum, c) => sum + c.totalDurationMs,
    0,
  );
  const durationRegressedFromZero =
    beforeTotalRenderMs === 0 && afterTotalRenderMs > 0;
  const durationRegPassed =
    !durationRegressedFromZero &&
    (overallDurationChangePercent === null ||
      overallDurationChangePercent <= effective.maxDurationRegressionPercent);
  checks.push({
    metric: "maxDurationRegressionPercent",
    actual: overallDurationChangePercent,
    threshold: effective.maxDurationRegressionPercent,
    passed: durationRegPassed,
    message: durationRegressedFromZero
      ? `Total render duration regressed from 0ms baseline to ${round2(afterTotalRenderMs)}ms.`
      : durationRegPassed
        ? `Total render duration change (${overallDurationChangePercent ?? 0}%) is within +${effective.maxDurationRegressionPercent}% limit.`
        : `Total render duration regressed by +${overallDurationChangePercent}% (limit: +${effective.maxDurationRegressionPercent}%).`,
  });
  if (!durationRegPassed) {
    const regressed = componentDiffs
      .filter((c) => c.totalMsDelta > 0)
      .sort((a, b) => b.totalMsDelta - a.totalMsDelta)[0];
    if (regressed) {
      recommendations.add(
        `${regressed.componentName} added +${regressed.totalMsDelta}ms total render duration. Verify recent edits did not introduce extra work or break memoization.`,
      );
    }
  }

  if (effective.maxTotalRenders !== undefined) {
    const totalRendersPassed =
      after.totalRenderEvents <= effective.maxTotalRenders;
    checks.push({
      metric: "maxTotalRenders",
      actual: after.totalRenderEvents,
      threshold: effective.maxTotalRenders,
      passed: totalRendersPassed,
      message: totalRendersPassed
        ? `Total renders (${after.totalRenderEvents}) is within cap (${effective.maxTotalRenders}).`
        : `Total renders (${after.totalRenderEvents}) exceeds cap (${effective.maxTotalRenders}).`,
    });
    if (!totalRendersPassed) {
      const topRenderer = [...after.components].sort(
        (a, b) => b.renderCount - a.renderCount,
      )[0];
      recommendations.add(
        `Total renders (${after.totalRenderEvents}) exceeded cap (${effective.maxTotalRenders}). Inspect ${topRenderer?.componentName ?? "top components"} for avoidable re-renders.`,
      );
    }
  }

  const violations = checks.filter((c) => !c.passed).map((c) => c.message);
  return {
    status: violations.length === 0 ? "PASS" : "FAIL",
    checks,
    violations,
    recommendations: [...recommendations],
  };
}

export class TelemetryStore {
  private renderEvents: (RenderEvent & EventSource)[] = [];
  private stallEvents: (JsStallEvent & EventSource)[] = [];
  private monitorTicks: (JsMonitorTick & EventSource)[] = [];
  private markEvents: (PerfMarkEvent & EventSource)[] = [];
  private snapshots = new Map<string, PerfSnapshot>();
  private readonly persistPath?: string;

  constructor(options: TelemetryStoreOptions = {}) {
    this.persistPath = options.persistPath;
    if (this.persistPath) {
      this.loadSnapshotsFromDisk();
    }
  }

  private loadSnapshotsFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (
          item &&
          typeof item === "object" &&
          "name" in item &&
          "summary" in item &&
          typeof item.name === "string" &&
          item.summary &&
          typeof item.summary === "object"
        ) {
          this.snapshots.set(item.name, item as PerfSnapshot);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[rn-perf-mcp] Failed to load snapshots from ${this.persistPath}: ${message}`,
      );
    }
  }

  private saveSnapshotsToDisk(): void {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.persistPath}.${process.pid}.tmp`;
      const payload = JSON.stringify([...this.snapshots.values()], null, 2);
      writeFileSync(tmpPath, payload, "utf8");
      renameSync(tmpPath, this.persistPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[rn-perf-mcp] Failed to persist snapshots to ${this.persistPath}: ${message}`,
      );
    }
  }

  ingestBatch(batch: TelemetryBatch): { accepted: number } {
    const source = {sessionId: batch.sessionId, appName: batch.appName};
    for (const event of batch.events) {
      if (event.type === "render") {
        this.renderEvents.push({...event, ...source});
      } else if (event.type === "js_stall") {
        this.stallEvents.push({...event, ...source});
      } else if (event.type === "js_monitor_tick") {
        this.monitorTicks.push({...event, ...source});
      } else {
        this.markEvents.push({...event, ...source});
      }
    }

    if (this.monitorTicks.length > MAX_EVENTS) this.monitorTicks = this.monitorTicks.slice(-MAX_EVENTS);
    if (this.renderEvents.length > MAX_EVENTS) {
      this.renderEvents = this.renderEvents.slice(-MAX_EVENTS);
    }
    if (this.stallEvents.length > MAX_EVENTS) {
      this.stallEvents = this.stallEvents.slice(-MAX_EVENTS);
    }
    if (this.markEvents.length > MAX_EVENTS) {
      this.markEvents = this.markEvents.slice(-MAX_EVENTS);
    }

    return { accepted: batch.events.length };
  }

  clearLiveEvents(interactionName?: string): void {
    if (!interactionName) {
      this.renderEvents = [];
      this.stallEvents = [];
      this.markEvents = [];
      this.monitorTicks = [];
      return;
    }
    this.monitorTicks = this.monitorTicks.filter(ev => ev.interactionName !== interactionName);
    this.renderEvents = this.renderEvents.filter(
      (ev) => ev.interactionName !== interactionName,
    );
    this.stallEvents = this.stallEvents.filter(
      (ev) => ev.interactionName !== interactionName,
    );
    this.markEvents = this.markEvents.filter(
      (ev) => ev.interactionName !== interactionName,
    );
  }

  getLiveCounts(): {
    renders: number;
    stalls: number;
    marks: number;
    snapshots: number;
  } {
    return {
      renders: this.renderEvents.length,
      stalls: this.stallEvents.length,
      marks: this.markEvents.length,
      snapshots: this.snapshots.size,
    };
  }

  computeSummary(interactionName?: string): TelemetrySummary {
    const interactionsSet = new Set<string>();
    for (const ev of this.renderEvents) {
      if (ev.interactionName) interactionsSet.add(ev.interactionName);
    }
    for (const ev of this.stallEvents) {
      if (ev.interactionName) interactionsSet.add(ev.interactionName);
    }
    for (const ev of this.markEvents) {
      if (ev.interactionName) interactionsSet.add(ev.interactionName);
    }

    const filteredRenders = interactionName
      ? this.renderEvents.filter((ev) => ev.interactionName === interactionName)
      : this.renderEvents;
    const filteredStalls = interactionName
      ? this.stallEvents.filter((ev) => ev.interactionName === interactionName)
      : this.stallEvents;
    const filteredMarks = interactionName
      ? this.markEvents.filter((ev) => ev.interactionName === interactionName)
      : this.markEvents;

    const ticks = interactionName ? this.monitorTicks.filter(t => t.interactionName === interactionName) : this.monitorTicks;
    const sources = new Map<string, EventSource>();
    for (const {appName, sessionId} of [...filteredRenders, ...filteredStalls, ...filteredMarks, ...ticks]) {
      sources.set(JSON.stringify([appName, sessionId]), {appName, sessionId});
    }

    const byComponent = new Map<
      string,
      {
        renderCount: number;
        mountCount: number;
        updateCount: number;
        nestedUpdateCount: number;
        totalDurationMs: number;
        updateDurationMs: number;
        updateEvents: number;
        maxDurationMs: number;
        brokenMemoCount: number;
        memoWasteMs: number;
        memoBustedCounts: Map<string, number>;
        propCounts: Map<string, number>;
      }
    >();

    for (const ev of filteredRenders) {
      let entry = byComponent.get(ev.componentName);
      if (!entry) {
        entry = {
          renderCount: 0,
          mountCount: 0,
          updateCount: 0,
          nestedUpdateCount: 0,
          totalDurationMs: 0,
          updateDurationMs: 0,
          updateEvents: 0,
          maxDurationMs: 0,
          brokenMemoCount: 0,
          memoWasteMs: 0,
          memoBustedCounts: new Map(),
          propCounts: new Map(),
        };
        byComponent.set(ev.componentName, entry);
      }

      entry.renderCount += 1;
      if (ev.phase === "mount") entry.mountCount += 1;
      if (ev.phase === "update") {
        entry.updateCount += 1;
        entry.updateDurationMs += ev.actualDurationMs;
        entry.updateEvents += 1;
      }
      if (ev.phase === "nested-update") {
        entry.nestedUpdateCount += 1;
        entry.updateDurationMs += ev.actualDurationMs;
        entry.updateEvents += 1;
      }

      if (ev.memoized && ev.phase !== "mount") {
        if (ev.changedProps && ev.changedProps.length === 0) {
          entry.brokenMemoCount += 1;
          entry.memoWasteMs += ev.actualDurationMs;
        } else if (ev.changedProps && ev.changedProps.length > 0) {
          for (const prop of ev.changedProps) {
            entry.memoBustedCounts.set(
              prop,
              (entry.memoBustedCounts.get(prop) ?? 0) + 1,
            );
          }
        }
      }

      entry.totalDurationMs += ev.actualDurationMs;
      if (ev.actualDurationMs > entry.maxDurationMs) {
        entry.maxDurationMs = ev.actualDurationMs;
      }

      for (const prop of ev.changedProps ?? []) {
        entry.propCounts.set(prop, (entry.propCounts.get(prop) ?? 0) + 1);
      }
    }

    const components: ComponentStats[] = [];
    let totalBrokenMemoCount = 0;
    let totalMemoWasteMs = 0;
    for (const [componentName, entry] of byComponent.entries()) {
      totalBrokenMemoCount += entry.brokenMemoCount;
      totalMemoWasteMs += entry.memoWasteMs;

      const topChangedProps = [...entry.propCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([prop, count]) => ({ prop, count }));

      const memoBustedProps = [...entry.memoBustedCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([prop, count]) => ({ prop, count }));

      components.push({
        componentName,
        renderCount: entry.renderCount,
        mountCount: entry.mountCount,
        updateCount: entry.updateCount,
        nestedUpdateCount: entry.nestedUpdateCount,
        totalDurationMs: round2(entry.totalDurationMs),
        avgDurationMs: round2(entry.totalDurationMs / entry.renderCount),
        avgUpdateDurationMs:
          entry.updateEvents > 0
            ? round2(entry.updateDurationMs / entry.updateEvents)
            : null,
        maxDurationMs: round2(entry.maxDurationMs),
        brokenMemoCount: entry.brokenMemoCount,
        memoWasteMs: round2(entry.memoWasteMs),
        memoBustedProps,
        topChangedProps,
      });
    }

    components.sort((a, b) => b.totalDurationMs - a.totalDurationMs);

    const marksByName = new Map<string, number[]>();
    for (const mark of filteredMarks) {
      const list = marksByName.get(mark.name) ?? [];
      list.push(mark.durationMs);
      marksByName.set(mark.name, list);
    }

    const marks: PerfMarkStats[] = [...marksByName.entries()]
      .map(([name, durations]) => {
        const sum = durations.reduce((acc, v) => acc + v, 0);
        return {
          name,
          count: durations.length,
          avgDurationMs: round2(sum / durations.length),
          p95DurationMs: percentile95(durations),
          maxDurationMs: round2(Math.max(...durations)),
        };
      })
      .sort((a, b) => b.avgDurationMs - a.avgDurationMs);

    let totalStallMs = 0;
    let maxStallMs = 0;
    for (const stall of filteredStalls) {
      totalStallMs += stall.durationMs;
      if (stall.durationMs > maxStallMs) maxStallMs = stall.durationMs;
    }

    return {
      capturedAt: Date.now(),
      ...(interactionName ? { interactionName } : {}),
      interactions: [...interactionsSet],
      sources: [...sources.values()],
      stallDetectionThresholdMs: ticks.length ? Math.max(...ticks.map(t => t.thresholdMs)) : undefined,
      totalRenderEvents: filteredRenders.length,
      totalStallEvents: filteredStalls.length,
      totalMarkEvents: filteredMarks.length,
      maxStallMs: round2(maxStallMs),
      totalStallMs: round2(totalStallMs),
      totalBrokenMemoCount,
      totalMemoWasteMs: round2(totalMemoWasteMs),
      components,
      marks,
    };
  }

  getHotspots(limit = 10, interactionName?: string) {
    const summary = this.computeSummary(interactionName);
    return {
      ...summary,
      components: summary.components.slice(0, limit),
    };
  }

  takeSnapshot(
    name: string,
    resetAfter = false,
    interactionName?: string,
  ): PerfSnapshot {
    const snapshot: PerfSnapshot = {
      name,
      summary: this.computeSummary(interactionName),
    };
    if (this.snapshots.has(name)) {
      this.snapshots.delete(name);
    } else if (this.snapshots.size >= MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) {
        this.snapshots.delete(oldest);
      }
    }
    this.snapshots.set(name, snapshot);
    this.saveSnapshotsToDisk();
    if (resetAfter) {
      this.clearLiveEvents(interactionName);
    }
    return snapshot;
  }

  listSnapshotNames(): string[] {
    return [...this.snapshots.keys()];
  }

  listSnapshots() {
    return [...this.snapshots.values()].map((s) => ({
      name: s.name,
      capturedAt: s.summary.capturedAt,
      interactionName: s.summary.interactionName,
      totalRenderEvents: s.summary.totalRenderEvents,
      totalStallEvents: s.summary.totalStallEvents,
      totalMarkEvents: s.summary.totalMarkEvents ?? 0,
      maxStallMs: s.summary.maxStallMs,
    }));
  }

  compareSnapshots(
    beforeName: string,
    afterName: string,
    budget?: PerfBudget,
  ) {
    return this.compareSnapshotGroups([beforeName], [afterName], budget);
  }

  compareSnapshotGroups(
    beforeNames: string[],
    afterNames: string[],
    budget?: PerfBudget,
  ) {
    if (beforeNames.length === 0 || afterNames.length === 0) {
      throw new Error(
        "Both beforeNames and afterNames must contain at least one snapshot name.",
      );
    }

    const resolveGroup = (names: string[]) => {
      const missing: string[] = [];
      const found: PerfSnapshot[] = [];
      for (const name of names) {
        const snap = this.snapshots.get(name);
        if (snap) found.push(snap);
        else missing.push(name);
      }
      if (missing.length > 0) {
        throw new Error(
          `Snapshot not found: ${missing.join(", ")}. Available: ${this.listSnapshotNames().join(", ") || "none"}`,
        );
      }
      return found;
    };

    const beforeGroup = resolveGroup(beforeNames);
    const afterGroup = resolveGroup(afterNames);

    const beforeSummary =
      beforeGroup.length === 1
        ? beforeGroup[0]!.summary
        : aggregateSummariesMedian(beforeGroup.map((s) => s.summary));
    const afterSummary =
      afterGroup.length === 1
        ? afterGroup[0]!.summary
        : aggregateSummariesMedian(afterGroup.map((s) => s.summary));

    const warnings: string[] = [];
    if (beforeSummary.interactionName !== afterSummary.interactionName) {
      warnings.push(
        `Interaction mismatch: "${beforeSummary.interactionName ?? "all"}" vs "${afterSummary.interactionName ?? "all"}".`,
      );
    }

    const componentDiffs = buildComponentDiffs(beforeSummary, afterSummary);
    const beforeTotalRenderMs = round2(
      beforeSummary.components.reduce((sum, c) => sum + c.totalDurationMs, 0),
    );
    const afterTotalRenderMs = round2(
      afterSummary.components.reduce((sum, c) => sum + c.totalDurationMs, 0),
    );
    const renderChangePercent = percentChange(
      beforeSummary.totalRenderEvents,
      afterSummary.totalRenderEvents,
    );
    const durationChangePercent = percentChange(
      beforeTotalRenderMs,
      afterTotalRenderMs,
    );

    const allRuns = [...beforeGroup, ...afterGroup];
    const incomplete = allRuns.filter(
      (s) =>
        !(s.summary.totalRenderEvents > 0 && s.summary.components.length > 0),
    );
    const reasons = incomplete.map(
      (s) => `Snapshot "${s.name}" has no render measurements.`,
    );
    const stallBudget = budget?.maxStallMs ?? DEFAULT_PERF_BUDGET.maxStallMs;
    for (const { name, summary } of allRuns) {
      if (
        summary.stallDetectionThresholdMs === undefined ||
        summary.stallDetectionThresholdMs > stallBudget
      ) {
        reasons.push(
          `Snapshot "${name}" lacks stall-monitor coverage at the ${stallBudget}ms budget.`,
        );
      }
    }
    if (allRuns.some((s) => (s.summary.sources?.length ?? 0) > 1)) {
      reasons.push(
        "A snapshot contains multiple runtime sessions. Clear telemetry and repeat the interaction.",
      );
    }
    const apps = new Set(
      allRuns.flatMap((s) =>
        (s.summary.sources ?? []).map((source) => source.appName),
      ),
    );
    if (apps.size > 1) reasons.push("Snapshots came from different apps.");
    if (new Set(allRuns.map((s) => s.summary.interactionName)).size > 1) {
      reasons.push("Snapshots cover different interactions.");
    }
    const budgetResult: PerfBudgetResult = reasons.length
      ? {
          status: "INSUFFICIENT_DATA",
          checks: [],
          violations: reasons,
          recommendations: [
            "Repeat each run with the same interaction, render profiler and stall monitor.",
            ...renderRecommendations(afterSummary),
          ],
        }
      : evaluatePerfBudget(
          beforeSummary,
          afterSummary,
          componentDiffs,
          renderChangePercent,
          durationChangePercent,
          budget,
        );

    const groupRenderMs = (group: PerfSnapshot[]) =>
      group.map((s) =>
        round2(
          s.summary.components.reduce((sum, c) => sum + c.totalDurationMs, 0),
        ),
      );
    const beforeMsRuns = groupRenderMs(beforeGroup);
    const afterMsRuns = groupRenderMs(afterGroup);

    const isSingle = beforeGroup.length === 1 && afterGroup.length === 1;

    return {
      ...(isSingle
        ? { beforeName: beforeNames[0], afterName: afterNames[0] }
        : {
            beforeNames,
            afterNames,
            aggregation: "median" as const,
            runs: {
              before: beforeGroup.length,
              after: afterGroup.length,
            },
            variance: {
              beforeRenderMsRange: [
                Math.min(...beforeMsRuns),
                Math.max(...beforeMsRuns),
              ],
              afterRenderMsRange: [
                Math.min(...afterMsRuns),
                Math.max(...afterMsRuns),
              ],
            },
          }),
      beforeInteraction: beforeSummary.interactionName,
      afterInteraction: afterSummary.interactionName,
      ...(warnings.length > 0 ? { warnings } : {}),
      budgetResult,
      overall: {
        beforeTotalRenders: beforeSummary.totalRenderEvents,
        afterTotalRenders: afterSummary.totalRenderEvents,
        renderChangePercent,
        beforeTotalRenderMs,
        afterTotalRenderMs,
        durationChangePercent,
        beforeStalls: beforeSummary.totalStallEvents,
        afterStalls: afterSummary.totalStallEvents,
        stallCountDelta: round2(
          afterSummary.totalStallEvents - beforeSummary.totalStallEvents,
        ),
        beforeTotalStallMs: beforeSummary.totalStallMs,
        afterTotalStallMs: afterSummary.totalStallMs,
        totalStallMsDelta: round2(
          afterSummary.totalStallMs - beforeSummary.totalStallMs,
        ),
        beforeBrokenMemoCount: beforeSummary.totalBrokenMemoCount ?? 0,
        afterBrokenMemoCount: afterSummary.totalBrokenMemoCount ?? 0,
      },
      components: componentDiffs,
    };
  }
}
