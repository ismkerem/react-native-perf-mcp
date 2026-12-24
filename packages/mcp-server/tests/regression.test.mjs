import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { assertValidSerial, setupAdbReverse } from "../dist/android/adb.js";
import {
  parseColdStart,
  parseGfxInfo,
  parseMemInfo,
} from "../dist/android/parsers.js";
import { analyzeSourceFile } from "../dist/analyzer/rules.js";
import { groupFindingsByRule, scanPath } from "../dist/analyzer/scanner.js";
import { resolveCollectorPort } from "../dist/telemetry/httpCollector.js";
import { TelemetryStore } from "../dist/telemetry/store.js";
import { distillCpuProfileData } from "../dist/trace/cpuProfile.js";

function scanSnippet(code, fileName = "Test.tsx") {
  const sf = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  return analyzeSourceFile(sf, fileName);
}

test("store fails empty after snapshot instead of false PASS", () => {
  const store = new TelemetryStore();
  store.ingestBatch({
    sessionId: "s1",
    events: [
      {
        type: "render",
        timestamp: 1,
        componentName: "FeedCard",
        phase: "update",
        actualDurationMs: 20,
        interactionName: "scroll_feed",
      },
    ],
  });
  store.takeSnapshot("before", true, "scroll_feed");
  store.takeSnapshot("after", true, "scroll_feed");

  const result = store.compareSnapshots("before", "after");
  assert.equal(result.budgetResult.status, "FAIL");
  assert.equal(result.budgetResult.checks[0].metric, "afterEventCount");
});

test("store fails 0 -> 20 render regression and warns on interaction mismatch", () => {
  const store = new TelemetryStore();
  store.takeSnapshot("before", false, "flow_a");
  store.ingestBatch({
    sessionId: "s2",
    events: Array.from({ length: 20 }, (_, i) => ({
      type: "render",
      timestamp: i,
      componentName: "Card",
      phase: "update",
      actualDurationMs: 2,
      interactionName: "flow_b",
    })),
  });
  store.takeSnapshot("after", false, "flow_b");

  const result = store.compareSnapshots("before", "after");
  assert.equal(result.budgetResult.status, "FAIL");
  assert.ok(result.warnings?.some((w) => w.includes("Interaction mismatch")));
});

test("store resetAfter with interactionName preserves unrelated events", () => {
  const store = new TelemetryStore();
  store.ingestBatch({
    sessionId: "s3",
    events: [
      {
        type: "render",
        timestamp: 1,
        componentName: "Feed",
        phase: "update",
        actualDurationMs: 5,
        interactionName: "scroll",
      },
      {
        type: "render",
        timestamp: 2,
        componentName: "Modal",
        phase: "mount",
        actualDurationMs: 4,
        interactionName: "modal",
      },
    ],
  });

  store.takeSnapshot("scroll_snap", true, "scroll");
  assert.equal(store.getLiveCounts().renders, 1);
  assert.equal(store.computeSummary().components[0].componentName, "Modal");
});

test("store evaluates update avg separately from heavy one-time mount", () => {
  const store = new TelemetryStore();
  store.ingestBatch({
    sessionId: "s4",
    events: [
      {
        type: "render",
        timestamp: 1,
        componentName: "Screen",
        phase: "mount",
        actualDurationMs: 40,
      },
      {
        type: "render",
        timestamp: 2,
        componentName: "Screen",
        phase: "update",
        actualDurationMs: 5,
      },
    ],
  });
  store.takeSnapshot("before", false);
  store.takeSnapshot("after", false);

  const result = store.compareSnapshots("before", "after");
  assert.equal(result.budgetResult.status, "PASS");
});

test("resolveCollectorPort handles empty and invalid values safely", () => {
  assert.equal(resolveCollectorPort(""), 43127);
  assert.equal(resolveCollectorPort("abc"), 43127);
  assert.equal(resolveCollectorPort("70000"), 43127);
  assert.equal(resolveCollectorPort("44000"), 44000);
});

test("adb serial validator rejects flag injection and parsers handle commas/errors", () => {
  assert.throws(() => assertValidSerial("--version"));
  assert.throws(() => assertValidSerial("-d"));
  assert.doesNotThrow(() => assertValidSerial("emulator-5554"));
  assert.doesNotThrow(() => assertValidSerial("192.168.1.10:5555"));

  const mem = parseMemInfo("TOTAL PSS: 123,456\nJava Heap: 12,345\n");
  assert.equal(mem.totalPssMb, 120.56);
  assert.equal(mem.javaHeapMb, 12.06);

  const gfxMissing = parseGfxInfo("No process found for: com.missing.app");
  assert.equal(gfxMissing.processFound, false);

  assert.throws(() =>
    parseColdStart("Error type 3\nError: Activity class does not exist.", "a/.B"),
  );
});

test("AST rules ignore setTimeout/setNativeProps/join and catch lodash named imports and Animated.FlatList", () => {
  const code = `
    import { debounce } from "lodash";
    export function Demo({ items, refObj }) {
      React.useEffect(() => {
        setTimeout(() => {}, 50);
        setInterval(() => {}, 500);
        refObj.current?.setNativeProps({});
        setState(1);
      }, []);
      return (
        <ScrollView onPress={() => items.map(x => x)}>
          <Text>{items.map(x => x.name).join(",")}</Text>
          <Animated.FlatList data={items} renderItem={({ item }) => <Text>{item}</Text>} />
        </ScrollView>
      );
    }
  `;

  const findings = scanSnippet(code);
  const rules = findings.map((f) => f.rule);

  assert.ok(rules.includes("heavy-barrel-import"));
  assert.ok(rules.includes("flatlist-inline-render-item"));
  assert.ok(rules.includes("flatlist-missing-key-extractor"));
  assert.equal(
    findings.filter((f) => f.rule === "use-effect-sync-set-state").length,
    1,
  );
  assert.equal(
    findings.filter((f) => f.rule === "scrollview-map-list").length,
    0,
  );

  const grouped = groupFindingsByRule(findings);
  const syncRule = grouped.find((g) => g.rule === "use-effect-sync-set-state");
  assert.ok(syncRule && !syncRule.message.includes("setState("));
});

test("cpuProfile strips Metro query strings and tracks filtered time", () => {
  const result = distillCpuProfileData({
    nodes: [
      { id: 1, callFrame: { functionName: "(idle)" } },
      {
        id: 2,
        callFrame: {
          functionName: "renderRow",
          url: "http://localhost:8081/index.bundle?platform=android&dev=true",
          lineNumber: 9,
        },
      },
    ],
    samples: [1, 2, 2],
    timeDeltas: [4000, 3000, 3000],
  });

  assert.equal(result.totalDurationMs, 10);
  assert.equal(result.filteredTimeMs, 4);
  assert.equal(result.filteredTimePercent, 40);
  assert.equal(result.topFunctions[0].location, "index.bundle:10");
});

test("TelemetryStore persists snapshots across restarts", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rn-perf-snap-"));
  const snapFile = path.join(tmpDir, "snapshots.json");
  try {
    const store1 = new TelemetryStore({ persistPath: snapFile });
    store1.ingestBatch({
      sessionId: "p1",
      events: [
        {
          type: "render",
          timestamp: 1,
          componentName: "Feed",
          phase: "update",
          actualDurationMs: 11.5,
          interactionName: "scroll_feed",
        },
      ],
    });
    store1.takeSnapshot("before", true, "scroll_feed");

    const store2 = new TelemetryStore({ persistPath: snapFile });
    const list = store2.listSnapshots();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "before");
    assert.equal(list[0].interactionName, "scroll_feed");
    assert.equal(list[0].totalRenderEvents, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanPath detects React Compiler and downgrades memoization-sensitive findings", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rn-perf-compiler-"));
  try {
    writeFileSync(
      path.join(tmpDir, "app.json"),
      JSON.stringify({ expo: { experiments: { reactCompiler: true } } }),
      "utf8",
    );
    writeFileSync(
      path.join(tmpDir, "Screen.tsx"),
      `export function Screen({ items }) {
        return <FlatList data={items} renderItem={({ item }) => <Text>{item}</Text>} />;
      }`,
      "utf8",
    );

    const result = await scanPath(tmpDir);
    assert.equal(result.reactCompiler.enabled, true);
    const renderItemFinding = result.findings.find(
      (f) => f.rule === "flatlist-inline-render-item",
    );
    assert.ok(renderItemFinding);
    assert.equal(renderItemFinding.severity, "low");
    assert.match(renderItemFinding.suggestion, /React Compiler/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("setupAdbReverse rejects invalid TCP ports", async () => {
  await assert.rejects(() => setupAdbReverse(0));
  await assert.rejects(() => setupAdbReverse(70000));
});
