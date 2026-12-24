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
  PerfBudget,
  RenderEvent,
  TelemetryBatch,
} from "@react-native-perf-mcp/shared";

export interface TelemetryStoreOptions {
  persistPath?: string;
}

const MAX_EVENTS = 5000;
const MAX_SNAPSHOTS = 100;

const DEFAULT_PERF_BUDGET = {
  maxAvgRenderMs: 16.6,
  maxStallMs: 50,
  maxRenderRegressionPercent: 10,
  maxDurationRegressionPercent: 10,
} as const;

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
  topChangedProps: { prop: string; count: number }[];
}

export interface TelemetrySummary {
  capturedAt: number;
  interactionName?: string;
  interactions: string[];
  totalRenderEvents: number;
  totalStallEvents: number;
  maxStallMs: number;
  totalStallMs: number;
  components: ComponentStats[];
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
  status: "PASS" | "FAIL";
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
  const recommendations = new Set<string>();

  if (after.totalRenderEvents === 0 && after.totalStallEvents === 0) {
    const message =
      "After snapshot contains no telemetry events; reproduce the target interaction before verifying.";
    checks.push({
      metric: "afterEventCount",
      actual: 0,
      threshold: 1,
      passed: false,
      message,
    });
    recommendations.add(
      "Ensure the interaction ran with the matching interactionName (or without filtering) before calling take_perf_snapshot.",
    );
    return {
      status: "FAIL",
      checks,
      violations: [message],
      recommendations: [...recommendations],
    };
  }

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

  const nestedCount = after.components.reduce(
    (sum, c) => sum + c.nestedUpdateCount,
    0,
  );
  if (nestedCount > 0) {
    recommendations.add(
      `Detected ${nestedCount} nested-update render(s). Inspect useEffect chains that call setState synchronously after commit.`,
    );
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
  private renderEvents: RenderEvent[] = [];
  private stallEvents: JsStallEvent[] = [];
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
    for (const event of batch.events) {
      if (event.type === "render") {
        this.renderEvents.push(event);
      } else {
        this.stallEvents.push(event);
      }
    }

    if (this.renderEvents.length > MAX_EVENTS) {
      this.renderEvents = this.renderEvents.slice(-MAX_EVENTS);
    }
    if (this.stallEvents.length > MAX_EVENTS) {
      this.stallEvents = this.stallEvents.slice(-MAX_EVENTS);
    }

    return { accepted: batch.events.length };
  }

  clearLiveEvents(interactionName?: string): void {
    if (!interactionName) {
      this.renderEvents = [];
      this.stallEvents = [];
      return;
    }
    this.renderEvents = this.renderEvents.filter(
      (ev) => ev.interactionName !== interactionName,
    );
    this.stallEvents = this.stallEvents.filter(
      (ev) => ev.interactionName !== interactionName,
    );
  }

  getLiveCounts(): { renders: number; stalls: number; snapshots: number } {
    return {
      renders: this.renderEvents.length,
      stalls: this.stallEvents.length,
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

    const filteredRenders = interactionName
      ? this.renderEvents.filter((ev) => ev.interactionName === interactionName)
      : this.renderEvents;
    const filteredStalls = interactionName
      ? this.stallEvents.filter((ev) => ev.interactionName === interactionName)
      : this.stallEvents;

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

      entry.totalDurationMs += ev.actualDurationMs;
      if (ev.actualDurationMs > entry.maxDurationMs) {
        entry.maxDurationMs = ev.actualDurationMs;
      }

      for (const prop of ev.changedProps ?? []) {
        entry.propCounts.set(prop, (entry.propCounts.get(prop) ?? 0) + 1);
      }
    }

    const components: ComponentStats[] = [];
    for (const [componentName, entry] of byComponent.entries()) {
      const topChangedProps = [...entry.propCounts.entries()]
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
        topChangedProps,
      });
    }

    components.sort((a, b) => b.totalDurationMs - a.totalDurationMs);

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
      totalRenderEvents: filteredRenders.length,
      totalStallEvents: filteredStalls.length,
      maxStallMs: round2(maxStallMs),
      totalStallMs: round2(totalStallMs),
      components,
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
      maxStallMs: s.summary.maxStallMs,
    }));
  }

  compareSnapshots(
    beforeName: string,
    afterName: string,
    budget?: PerfBudget,
  ) {
    const before = this.snapshots.get(beforeName);
    const after = this.snapshots.get(afterName);

    if (!before || !after) {
      const missing = [!before ? beforeName : null, !after ? afterName : null]
        .filter(Boolean)
        .join(", ");
      throw new Error(
        `Snapshot not found: ${missing}. Available: ${this.listSnapshotNames().join(", ") || "none"}`,
      );
    }

    const warnings: string[] = [];
    if (before.summary.interactionName !== after.summary.interactionName) {
      warnings.push(
        `Interaction mismatch: "${before.summary.interactionName ?? "all"}" vs "${after.summary.interactionName ?? "all"}".`,
      );
    }

    const beforeMap = new Map(
      before.summary.components.map((c) => [c.componentName, c]),
    );
    const afterMap = new Map(
      after.summary.components.map((c) => [c.componentName, c]),
    );

    const allNames = new Set([...beforeMap.keys(), ...afterMap.keys()]);

    const componentDiffs: ComponentDiff[] = [...allNames].map(
      (componentName) => {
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
          renderDelta: afterRenders - beforeRenders,
          renderChangePercent: percentChange(beforeRenders, afterRenders),
          beforeTotalMs,
          afterTotalMs,
          totalMsDelta: round2(afterTotalMs - beforeTotalMs),
          totalMsChangePercent: percentChange(beforeTotalMs, afterTotalMs),
        };
      },
    );

    componentDiffs.sort(
      (a, b) => Math.abs(b.totalMsDelta) - Math.abs(a.totalMsDelta),
    );

    const beforeTotalRenderMs = round2(
      before.summary.components.reduce((sum, c) => sum + c.totalDurationMs, 0),
    );
    const afterTotalRenderMs = round2(
      after.summary.components.reduce((sum, c) => sum + c.totalDurationMs, 0),
    );
    const renderChangePercent = percentChange(
      before.summary.totalRenderEvents,
      after.summary.totalRenderEvents,
    );
    const durationChangePercent = percentChange(
      beforeTotalRenderMs,
      afterTotalRenderMs,
    );

    const budgetResult = evaluatePerfBudget(
      before.summary,
      after.summary,
      componentDiffs,
      renderChangePercent,
      durationChangePercent,
      budget,
    );

    return {
      beforeName,
      afterName,
      beforeInteraction: before.summary.interactionName,
      afterInteraction: after.summary.interactionName,
      ...(warnings.length > 0 ? { warnings } : {}),
      budgetResult,
      overall: {
        beforeTotalRenders: before.summary.totalRenderEvents,
        afterTotalRenders: after.summary.totalRenderEvents,
        renderChangePercent,
        beforeTotalRenderMs,
        afterTotalRenderMs,
        durationChangePercent,
        beforeStalls: before.summary.totalStallEvents,
        afterStalls: after.summary.totalStallEvents,
        stallCountDelta:
          after.summary.totalStallEvents - before.summary.totalStallEvents,
        beforeTotalStallMs: before.summary.totalStallMs,
        afterTotalStallMs: after.summary.totalStallMs,
        totalStallMsDelta: round2(
          after.summary.totalStallMs - before.summary.totalStallMs,
        ),
      },
      components: componentDiffs,
    };
  }
}
