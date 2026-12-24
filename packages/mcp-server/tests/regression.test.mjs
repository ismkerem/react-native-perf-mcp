import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  assertValidSerial,
  runAndroidLeakCycle,
  setupAdbReverse,
  stressScrollAndroid,
  swipeAndroid,
  tapAndroid,
} from "../dist/android/adb.js";
import { correlateJsAndAndroid } from "../dist/analysis/correlator.js";
import { analyzeMemoryTrend } from "../dist/analysis/memoryLeak.js";
import {
  parseColdStart,
  parseCpuUsage,
  parseForegroundApp,
  parseGfxInfo,
  parseMemInfo,
  parseWmSize,
} from "../dist/android/parsers.js";
import { parseGitDiffFileList } from "../dist/analyzer/gitDiff.js";
import { analyzeSourceFile } from "../dist/analyzer/rules.js";
import { groupFindingsByRule, scanPath } from "../dist/analyzer/scanner.js";
import { analyzeSourceMapData } from "../dist/bundle/analyzer.js";
import { parseCliArgs } from "../dist/cli.js";
import { scanTextForSecrets } from "../dist/security/secrets.js";
import { resolveCollectorPort } from "../dist/telemetry/httpCollector.js";
import { TelemetryStore } from "../dist/telemetry/store.js";
import { distillCpuProfileData } from "../dist/trace/cpuProfile.js";
import {
  assertValidMetroEndpoint,
  assertValidWsUrl,
  selectHermesTarget,
} from "../dist/trace/hermesCdp.js";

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

test("store reports insufficient evidence for an empty after snapshot", () => {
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
  assert.equal(result.budgetResult.status, "INSUFFICIENT_DATA");
});

test("store rejects an empty baseline and warns on interaction mismatch", () => {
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
  assert.equal(result.budgetResult.status, "INSUFFICIENT_DATA");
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
  store.ingestBatch({sessionId: "s4", events: [{type: "js_monitor_tick", timestamp: 2, thresholdMs: 50}]});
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

test("store detects broken memoization and invalidated memo props", () => {
  const store = new TelemetryStore();
  store.ingestBatch({
    sessionId: "m1",
    events: [
      {
        type: "render",
        timestamp: 1,
        componentName: "Row",
        phase: "update",
        actualDurationMs: 6.5,
        memoized: true,
        changedProps: [],
      },
      {
        type: "render",
        timestamp: 2,
        componentName: "Row",
        phase: "update",
        actualDurationMs: 5.5,
        memoized: true,
        changedProps: ["onPress"],
      },
    ],
  });
  store.takeSnapshot("b", false);
  store.takeSnapshot("a", false);
  const res = store.compareSnapshots("b", "a");
  assert.equal(res.overall.afterBrokenMemoCount, 1);
  assert.ok(
    res.budgetResult.recommendations.some((r) =>
      r.includes("update(s) with unchanged props"),
    ),
  );
  assert.ok(
    res.budgetResult.recommendations.some((r) =>
      r.includes("memoization was invalidated by prop changes: onPress(1)"),
    ),
  );
});

test("store aggregates multi-run snapshots by median and tracks perf_mark", () => {
  const store = new TelemetryStore();
  const addRun = (name, durMs, markMs) => {
    store.clearLiveEvents();
    store.ingestBatch({
      sessionId: name,
      events: [
        {
          type: "render",
          timestamp: 1,
          componentName: "Feed",
          phase: "update",
          actualDurationMs: durMs,
          interactionName: "scroll",
        },
        {
          type: "perf_mark",
          timestamp: 2,
          name: "tti",
          durationMs: markMs,
          interactionName: "scroll",
        },
      ],
    });
    store.ingestBatch({sessionId: name, events: [{type: "js_monitor_tick", timestamp: 2, thresholdMs: 50, interactionName: "scroll"}]});
    store.takeSnapshot(name, false, "scroll");
  };

  addRun("b1", 10, 400);
  addRun("b2", 12, 420);
  addRun("b3", 90, 900);
  addRun("a1", 5, 250);
  addRun("a2", 6, 260);
  addRun("a3", 50, 800);

  const cmp = store.compareSnapshotGroups(
    ["b1", "b2", "b3"],
    ["a1", "a2", "a3"],
  );
  assert.equal(cmp.aggregation, "median");
  assert.equal(cmp.overall.beforeTotalRenderMs, 12);
  assert.equal(cmp.overall.afterTotalRenderMs, 6);
  assert.equal(cmp.overall.durationChangePercent, -50);
  assert.equal(cmp.budgetResult.status, "PASS");
  assert.deepEqual(cmp.variance.beforeRenderMsRange, [10, 90]);
});

test("adb input helpers reject invalid coordinates and durations", async () => {
  await assert.rejects(() => tapAndroid(-1, 100));
  await assert.rejects(() => swipeAndroid(0, 0, 100, 100, 0));
  await assert.rejects(() => swipeAndroid(0, 0, 100, 100, 20000));
});

test("analyzeSourceMapData attributes bytes to scoped and unscoped packages", () => {
  const result = analyzeSourceMapData(
    {
      version: 3,
      sources: [
        "src/App.tsx",
        "node_modules/lodash/lodash.js",
        "node_modules/@react-navigation/native/index.js",
      ],
      sourcesContent: ["a".repeat(100), "b".repeat(600), "c".repeat(300)],
    },
    "index.android.bundle.map",
    5,
  );
  assert.equal(result.totalBytes, 1000);
  assert.equal(result.topPackages[0].packageName, "lodash");
  assert.equal(result.topPackages[0].percent, 60);
  assert.equal(result.topPackages[1].packageName, "@react-navigation/native");
  assert.equal(result.topPackages[2].packageName, "(app)");
});

test("AST rules catch FlashList, nested ScrollView list, inline data/header, Animated native driver, contentContainerStyle, and console.log", () => {
  const code = `
    export function Heavy({ anim }) {
      Animated.timing(anim, { toValue: 1, useNativeDriver: false }).start();
      console.log("debug");
      return (
        <ScrollView contentContainerStyle={{ padding: 8 }}>
          <FlashList
            data={[1, 2, 3]}
            renderItem={({ item }) => <Text>{item}</Text>}
            ListHeaderComponent={() => <View />}
          />
        </ScrollView>
      );
    }
  `;
  const findings = scanSnippet(code);
  const rules = new Set(findings.map((f) => f.rule));
  assert.ok(rules.has("flatlist-nested-in-scrollview"));
  assert.ok(rules.has("list-inline-data-literal"));
  assert.ok(rules.has("list-inline-component-prop"));
  assert.ok(rules.has("flatlist-inline-render-item"));
  assert.ok(rules.has("animated-missing-native-driver"));
  assert.ok(rules.has("inline-object-style-prop"));
  assert.ok(rules.has("console-log-statement"));
});

test("scanTextForSecrets detects exposed keys and masks preview values", () => {
  const sample = [
    'const k = "sk-proj-1234567890abcdefghijklmnop";',
    'const apiKey = "super_secret_token_value_1234";',
  ].join("\n");
  const findings = scanTextForSecrets(sample, "config.ts");
  assert.equal(findings.length, 2);
  assert.ok(findings[0].preview.includes("..."));
  assert.ok(!findings[0].preview.includes("1234567890"));
});

test("correlateJsAndAndroid classifies js-bound vs ui-or-gpu-bound vs mixed", () => {
  const store = new TelemetryStore();
  store.ingestBatch({
    sessionId: "c1",
    events: [
      {
        type: "render",
        timestamp: 1,
        componentName: "Card",
        phase: "update",
        actualDurationMs: 25,
      },
    ],
  });
  const hotJs = store.computeSummary();
  const smoothGfx = {
    processFound: true,
    totalFrames: 120,
    jankyFrames: 1,
    jankPercent: 0.8,
    p50Ms: 8,
    p90Ms: 12,
    p95Ms: 14,
    p99Ms: 18,
    missedVsync: 0,
    slowUiThread: 0,
  };
  const jankyGfx = { ...smoothGfx, jankPercent: 18, p95Ms: 32, slowUiThread: 5 };
  const mem = { totalPssMb: 180, javaHeapMb: 40, nativeHeapMb: 60, graphicsMb: 30 };

  assert.equal(correlateJsAndAndroid(hotJs, smoothGfx, mem).classification, "js-bound");
  assert.equal(correlateJsAndAndroid(hotJs, jankyGfx, mem).classification, "mixed");

  const cleanJs = new TelemetryStore().computeSummary();
  assert.equal(correlateJsAndAndroid(cleanJs, jankyGfx, mem).classification, "insufficient-data");
  assert.equal(correlateJsAndAndroid(cleanJs, smoothGfx, mem).jsPressure, "unknown");
  assert.equal(correlateJsAndAndroid(hotJs, parseGfxInfo("Total frames rendered: 0"), mem).nativePressure, "unknown");
  assert.equal(correlateJsAndAndroid(hotJs, parseGfxInfo("Total frames rendered: 100"), mem).nativePressure, "unknown");
  assert.equal(correlateJsAndAndroid(cleanJs, parseGfxInfo(""), mem).classification, "insufficient-data");
  const measuredJs = { ...hotJs, stallDetectionThresholdMs: 50, components: hotJs.components.map(c => ({ ...c, avgUpdateDurationMs: 2 })) };
  assert.equal(correlateJsAndAndroid(measuredJs, jankyGfx, mem).classification, "ui-or-gpu-bound");
  const named = {...measuredJs, sources: [{sessionId: "c1", appName: "com.example.test"}]};
  assert.equal(correlateJsAndAndroid(named, smoothGfx, mem, "com.example.test").classification, "healthy");
  assert.equal(correlateJsAndAndroid(named, smoothGfx, mem, "com.example.other").classification, "insufficient-data");
});

test("analyzeMemoryTrend detects LIKELY_LEAK and STABLE trends", () => {
  const leak = analyzeMemoryTrend([
    { totalPssMb: 120, graphicsMb: 20 },
    { totalPssMb: 126, graphicsMb: 24 },
    { totalPssMb: 132, graphicsMb: 28 },
    { totalPssMb: 139, graphicsMb: 32 },
  ]);
  assert.equal(leak.verdict, "LIKELY_LEAK");
  assert.equal(leak.netGrowthMb, 19);
  assert.ok(leak.recommendations.some((r) => r.includes("Graphics memory")));

  const stable = analyzeMemoryTrend([
    { totalPssMb: 120 },
    { totalPssMb: 122 },
    { totalPssMb: 119 },
    { totalPssMb: 121 },
  ]);
  assert.equal(stable.verdict, "STABLE");
});

test("parseWmSize, parseCpuUsage, and stressScrollAndroid validation work", async () => {
  assert.deepEqual(
    parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600\n"),
    { width: 720, height: 1600 },
  );
  const topSample = [
    "  PID USER         PR  NI VIRT  RES  SHR S[%CPU] %MEM     TIME+ ARGS",
    "12345 u0_a210      10 -10  15G 180M 120M S 42.3   4.5   0:12.34 com.example.app",
  ].join("\n");
  assert.deepEqual(parseCpuUsage(topSample, "com.example.app"), {
    pid: 12345,
    cpuPercent: 42.3,
  });

  await assert.rejects(() =>
    stressScrollAndroid({ packageName: "com.example.app", swipes: 0 }),
  );
  await assert.rejects(() =>
    stressScrollAndroid({ packageName: "com.example.app", swipeDurationMs: 10 }),
  );
});

test("AST rules detect useEffect missing cleanup and jsx-prop-spreading", () => {
  const code = `
    export function Leaky(props) {
      useEffect(() => {
        const sub = emitter.addEventListener("change", () => {});
      }, []);
      useEffect(() => {
        const id = setInterval(() => {}, 1000);
        return () => clearInterval(id);
      }, []);
      return <Child {...props} />;
    }
  `;
  const findings = scanSnippet(code);
  assert.equal(
    findings.filter((f) => f.rule === "use-effect-missing-cleanup").length,
    1,
  );
  assert.equal(
    findings.filter((f) => f.rule === "jsx-prop-spreading").length,
    1,
  );
});

test("parseGitDiffFileList filters to unique scannable JS/TS files", () => {
  const output = [
    "src/Screen.tsx",
    "src/Screen.tsx",
    "README.md",
    "types/env.d.ts",
    "dist/index.bundle.js",
    "src\\utils\\format.ts",
  ].join("\n");
  assert.deepEqual(parseGitDiffFileList(output), [
    "src/Screen.tsx",
    "src/utils/format.ts",
  ]);
});

test("runAndroidLeakCycle validates cycles and settleMs bounds", async () => {
  await assert.rejects(() =>
    runAndroidLeakCycle({ packageName: "com.example.app", openX: 100, openY: 200, cycles: 2 }),
  );
  await assert.rejects(() =>
    runAndroidLeakCycle({ packageName: "com.example.app", openX: -1, openY: 200, cycles: 4 }),
  );
  await assert.rejects(() =>
    runAndroidLeakCycle({ packageName: "com.example.app", openX: 100, openY: 200, settleMs: 50 }),
  );
});

test("hermesCdp enforces loopback hosts and prefers Hermes debug targets", () => {
  assert.doesNotThrow(() => assertValidMetroEndpoint("127.0.0.1", 8081));
  assert.throws(() => assertValidMetroEndpoint("example.com", 8081));
  assert.throws(() => assertValidMetroEndpoint("127.0.0.1", 70000));

  const picked = selectHermesTarget([
    { title: "Other", webSocketDebuggerUrl: "ws://127.0.0.1:8081/other" },
    { title: "Hermes React Native", webSocketDebuggerUrl: "ws://127.0.0.1:8081/hermes" },
  ]);
  assert.equal(picked?.webSocketDebuggerUrl, "ws://127.0.0.1:8081/hermes");

  const skippedWorklet = selectHermesTarget([
    {
      title: "com.example.app",
      description: "Reanimated UI runtime [C++ connection]",
      webSocketDebuggerUrl: "ws://127.0.0.1:8081/ui",
    },
    {
      title: "com.example.app",
      description: "Custom JS runtime",
      webSocketDebuggerUrl: "ws://127.0.0.1:8081/js",
    },
  ]);
  assert.equal(skippedWorklet?.webSocketDebuggerUrl, "ws://127.0.0.1:8081/js");
});

test("cpuProfile strips Expo/Metro //& virtual query URLs and filters [GC ...] frames", () => {
  const result = distillCpuProfileData({
    nodes: [
      { id: 1, callFrame: { functionName: "[GC Young Gen]", url: "[suspended]" } },
      {
        id: 2,
        callFrame: {
          functionName: "commitMutationEffectsOnFiber",
          url: "http://127.0.0.1:8081/node_modules/expo-router/entry.bundle//&platform=android&dev=true&app=com.example.app",
          lineNumber: 14602,
        },
      },
    ],
    samples: [1, 2],
    timeDeltas: [4000, 6000],
  });
  assert.equal(result.filteredTimeMs, 4);
  assert.equal(result.topFunctions.length, 1);
  assert.equal(result.topFunctions[0].location, "entry.bundle:14603");
});

test("parseForegroundApp extracts package and activity from dumpsys activities", () => {
  assert.deepEqual(
    parseForegroundApp(
      "  topResumedActivity=ActivityRecord{192919482 u0 com.example.app/.MainActivity t42}",
    ),
    {
      foregroundPackage: "com.example.app",
      foregroundActivity: "com.example.app/.MainActivity",
    },
  );
});

test("parseGfxInfo nulls out 4950ms sentinel percentiles when totalFrames is 0", () => {
  const zeroFrameOutput = [
    "** Graphics info for pid 1234 [com.example.app] **",
    "Total frames rendered: 0",
    "Janky frames: 0 (0.00%)",
    "50th percentile: 4950ms",
    "90th percentile: 4950ms",
    "95th percentile: 4950ms",
    "99th percentile: 4950ms",
    "Number Missed Vsync: 0",
    "Number Slow UI thread: 0",
  ].join("\n");

  const parsed = parseGfxInfo(zeroFrameOutput);
  assert.equal(parsed.processFound, true);
  assert.equal(parsed.totalFrames, 0);
  assert.equal(parsed.p50Ms, null);
  assert.equal(parsed.p90Ms, null);
  assert.equal(parsed.p95Ms, null);
  assert.equal(parsed.p99Ms, null);
});

test("assertValidWsUrl allows only loopback ws/wss URLs", () => {
  assert.doesNotThrow(() => assertValidWsUrl("ws://127.0.0.1:8081/page/1"));
  assert.doesNotThrow(() => assertValidWsUrl("ws://localhost:8081/hermes"));
  assert.doesNotThrow(() => assertValidWsUrl("wss://[::1]:8081/hermes"));
  assert.throws(() => assertValidWsUrl("ws://example.com:8081/hermes"));
  assert.throws(() => assertValidWsUrl("ws://169.254.169.254/latest"));
  assert.throws(() => assertValidWsUrl("http://127.0.0.1:8081/json/list"));
  assert.throws(() => assertValidWsUrl("not-a-url"));
});

test("MCP stdio server completes initialize, tools/list (24 tools), and ping_rn_perf", async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const stdioEntry = path.resolve(testDir, "../dist/stdio.js");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rn-perf-mcp-e2e-"));
  const port = String(45000 + Math.floor(Math.random() * 10000));

  const child = spawn(process.execPath, [stdioEntry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      RN_PERF_PORT: port,
      RN_PERF_SNAPSHOT_FILE: path.join(tmpDir, "snapshots.json"),
    },
  });

  const pending = new Map();
  let buffer = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === "number" && pending.has(msg.id)) {
          const { resolve, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
      }
    }
  });

  const sendRequest = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method}`));
      }, 8000);
      pending.set(id, { resolve, timer });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });

  try {
    const initRes = await sendRequest(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "regression-e2e", version: "1.0.0" },
    });
    assert.ok(initRes.result?.serverInfo?.name);

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );

    const listRes = await sendRequest(2, "tools/list", {});
    const toolNames = (listRes.result?.tools ?? []).map((t) => t.name);
    assert.equal(toolNames.length, 24);
    assert.ok(toolNames.includes("profile_scroll"));
    assert.ok(toolNames.includes("ping_rn_perf"));
    assert.ok(toolNames.includes("android_stress_scroll"));
    assert.ok(toolNames.includes("android_leak_cycle"));
    assert.ok(toolNames.includes("capture_hermes_cpu_profile"));

    const pingRes = await sendRequest(3, "tools/call", {
      name: "ping_rn_perf",
      arguments: { message: "e2e-ok" },
    });
    const text = pingRes.result?.content?.[0]?.text ?? "";
    assert.match(text, /e2e-ok/);

    const promptsRes = await sendRequest(4, "prompts/list", {});
    const promptNames = (promptsRes.result?.prompts ?? []).map((p) => p.name);
    assert.deepEqual(promptNames.sort(), [
      "rn_leak_hunt",
      "rn_perf_audit",
      "rn_pr_perf_check",
    ]);

    const promptGetRes = await sendRequest(5, "prompts/get", {
      name: "rn_perf_audit",
      arguments: { targetPath: "src/Feed.tsx", interactionName: "scroll_feed" },
    });
    const promptText = promptGetRes.result?.messages?.[0]?.content?.text ?? "";
    assert.match(promptText, /src\/Feed\.tsx/);
    assert.match(promptText, /scroll_feed/);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill();
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI parseCliArgs and standalone scan --fail-on work end-to-end", async () => {
  assert.equal(parseCliArgs(["--help"]).command, "help");
  assert.deepEqual(
    parseCliArgs(["scan", "./src", "--diff", "--base", "main", "--secrets", "--fail-on", "high", "--json"]),
    {
      command: "scan",
      targetPath: "./src",
      diff: true,
      baseRef: "main",
      secrets: true,
      failOn: "high",
      json: true,
    },
  );
  assert.throws(() => parseCliArgs(["scan", "--fail-on", "critical"]));
  assert.throws(() => parseCliArgs(["unknown"]));

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const stdioEntry = path.resolve(testDir, "../dist/stdio.js");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rn-perf-cli-e2e-"));
  try {
    writeFileSync(
      path.join(tmpDir, "BadScreen.tsx"),
      `export function Bad({ items }) {
        return <ScrollView>{items.map(i => <Text key={i}>{i}</Text>)}</ScrollView>;
      }`,
      "utf8",
    );

    const runScan = (args) =>
      new Promise((resolve) => {
        const proc = spawn(process.execPath, [stdioEntry, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (d) => {
          stdout += d;
        });
        proc.once("exit", (code) => resolve({ code, stdout }));
      });

    const failRun = await runScan(["scan", tmpDir, "--fail-on", "high", "--json"]);
    assert.equal(failRun.code, 1);
    const parsed = JSON.parse(failRun.stdout);
    assert.equal(parsed.summary.high, 1);

    const passRun = await runScan(["scan", tmpDir, "--json"]);
    assert.equal(passRun.code, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mixed apps or sessions cannot supply a healthy classification or a passing budget", () => {
  const s = new TelemetryStore();
  for (const app of ["a", "b"]) {
    s.ingestBatch({
      appName: app,
      sessionId: app,
      events: [
        {
          type: "render",
          phase: "update",
          componentName: "Feed",
          actualDurationMs: 3,
          timestamp: 2,
        },
      ],
    });
    s.takeSnapshot(app);
  }
  const summary = s.computeSummary();
  const gfx = parseGfxInfo(
    "Total frames rendered: 100\nJanky frames: 0 (0%)\n95th percentile: 10ms",
  );
  assert.equal(
    correlateJsAndAndroid(summary, gfx, { totalPssMb: null }).classification,
    "insufficient-data",
  );
  assert.equal(
    s.compareSnapshots("a", "b").budgetResult.status,
    "INSUFFICIENT_DATA",
  );
});

test("mark-only, stall-only and empty runs cannot pass a render budget, including median groups", () => {
  const s = new TelemetryStore();
  const take = (name, events) => {
    s.ingestBatch({
      sessionId: name,
      events: [
        ...events,
        { type: "js_monitor_tick", timestamp: 1, thresholdMs: 50 },
      ],
    });
    s.takeSnapshot(name, true);
  };
  take("good", [
    {
      type: "render",
      timestamp: 1,
      componentName: "Feed",
      phase: "update",
      actualDurationMs: 3,
    },
  ]);
  take("mark", [
    { type: "perf_mark", timestamp: 2, name: "end", durationMs: 1 },
  ]);
  take("stall", [{ type: "js_stall", timestamp: 2, durationMs: 60 }]);
  take("empty", []);
  for (const bad of ["mark", "stall", "empty"]) {
    assert.equal(
      s.compareSnapshots("good", bad).budgetResult.status,
      "INSUFFICIENT_DATA",
    );
    assert.equal(
      s.compareSnapshots(bad, "good").budgetResult.status,
      "INSUFFICIENT_DATA",
    );
    assert.equal(
      s.compareSnapshotGroups(["good"], ["good", bad, "good"]).budgetResult
        .status,
      "INSUFFICIENT_DATA",
    );
  }
});

test("renders alone cannot claim a quiet or sufficiently sensitive stall monitor", () => {
  const s = new TelemetryStore();
  s.ingestBatch({
    sessionId: "s",
    events: [
      {
        type: "render",
        phase: "update",
        componentName: "Feed",
        actualDurationMs: 1,
        timestamp: 1,
      },
    ],
  });
  s.takeSnapshot("unmonitored");
  const gfx = parseGfxInfo(
    "Total frames rendered: 100\nJanky frames: 0 (0%)\n95th percentile: 10ms",
  );
  assert.equal(
    correlateJsAndAndroid(s.computeSummary(), gfx, {}).classification,
    "insufficient-data",
  );
  s.ingestBatch({
    sessionId: "s",
    events: [{ type: "js_monitor_tick", timestamp: 2, thresholdMs: 50 }],
  });
  s.takeSnapshot("monitored");
  assert.equal(
    s.compareSnapshots("unmonitored", "monitored").budgetResult.status,
    "INSUFFICIENT_DATA",
  );
  assert.equal(
    s.compareSnapshots("monitored", "monitored", { maxStallMs: 10 })
      .budgetResult.status,
    "INSUFFICIENT_DATA",
  );
  assert.equal(
    s.compareSnapshots("monitored", "monitored").budgetResult.status,
    "PASS",
  );
  assert.equal(
    correlateJsAndAndroid(s.computeSummary(), gfx, {}).classification,
    "healthy",
  );
});
