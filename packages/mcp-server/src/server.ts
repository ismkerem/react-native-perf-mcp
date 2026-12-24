import { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_COLLECTOR_PORT, PerfBudgetSchema } from "@ismkerem/react-native-perf-mcp-shared";
import { z } from "zod";
import {
  getAndroidPerfSnapshot,
  listAndroidDevicesWithForeground,
  measureAndroidColdStart,
  runAndroidLeakCycle,
  setupAdbReverse,
  stressScrollAndroid,
  swipeAndroid,
  tapAndroid,
} from "./android/adb.js";
import { profileScroll, ScrollOptions } from "./analysis/profileScroll.js";
import { correlateJsAndAndroid } from "./analysis/correlator.js";
import { analyzeMemoryTrend } from "./analysis/memoryLeak.js";
import { scanGitDiff } from "./analyzer/gitDiff.js";
import { groupFindingsByRule, scanPath } from "./analyzer/scanner.js";
import { analyzeBundleFile } from "./bundle/analyzer.js";
import { scanSecretsInPath } from "./security/secrets.js";
import { TelemetryStore } from "./telemetry/store.js";
import { distillCpuProfileFile } from "./trace/cpuProfile.js";
import { captureHermesCpuProfile } from "./trace/hermesCdp.js";

export function createServer(store: TelemetryStore) {
  const server = new McpServer({
    name: "react-native-perf-mcp",
    version: "0.1.0-alpha.0",
  }, {
    instructions: "For a general Android app performance check, call android_list_devices first to discover connected devices and the active foregroundPackage (or read applicationId from the project). On the open screen, call profile_scroll with phase 'before' and a named baseline to measure Android frames and Hermes JS during the same swipes. Report the measured scope, JS samples, frame count, jankPercent, p95Ms, and top hot functions. Use phase 'after' only to verify a real code change. Use scan_static_antipatterns (compact: true) as follow-up leads.",
  });

  server.registerTool(
    "ping_rn_perf",
    {
      description:
        "Verify that the rn-perf-mcp server is running and responsive.",
      inputSchema: z.object({
        message: z
          .string()
          .optional()
          .describe("Optional test message to echo back"),
      }),
    },
    async ({ message }) => ({
      content: [
        {
          type: "text",
          text: `rn-perf-mcp is alive!${message ? ` Echo: ${message}` : ""}`,
        },
      ],
    }),
  );

  server.registerTool(
    "scan_static_antipatterns",
    {
      description:
        "Scan a React Native file or directory using the TypeScript AST for common static performance anti-patterns. Treat findings as investigation leads, not proof of runtime slowness.",
      inputSchema: z.object({
        targetPath: z
          .string()
          .describe("Absolute path to a React Native source file or directory"),
        maxFindings: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of findings to return (default: 25)"),
        compact: z
          .boolean()
          .optional()
          .describe(
            "Group repeated findings by rule to minimize token usage (default: true)",
          ),
      }),
    },
    async ({ targetPath, maxFindings, compact }) => {
      try {
        const limit = maxFindings ?? 25;
        const useCompact = compact ?? true;
        const result = await scanPath(targetPath);
        const payload = useCompact
          ? {
              targetPath: result.targetPath,
              scannedFiles: result.scannedFiles,
              skippedFiles: result.skippedFiles,
              truncated: result.truncated,
              reactCompiler: result.reactCompiler,
              summary: result.summary,
              groupedFindings: groupFindingsByRule(result.findings),
            }
          : {
              ...result,
              returnedFindings: Math.min(result.findings.length, limit),
              findings: result.findings.slice(0, limit),
            };
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to scan path: ${message}` }],
        };
      }
    },
  );

  server.registerTool(
    "scan_git_diff",
    {
      description:
        "Scan only React Native source files changed in the current git diff (plus untracked files) to keep PR and pre-commit reviews fast and low-token.",
      inputSchema: z.object({
        repoPath: z
          .string()
          .describe("Absolute path to the target git repository"),
        baseRef: z
          .string()
          .optional()
          .describe("Optional git base ref to diff against, e.g. main or HEAD~1"),
        compact: z
          .boolean()
          .optional()
          .describe("Group repeated findings by rule (default: true)"),
      }),
    },
    async ({ repoPath, baseRef, compact }) => {
      try {
        const result = await scanGitDiff(repoPath, baseRef, compact ?? true);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "get_perf_hotspots",
    {
      description:
        "Return the top N most expensive React Native components and JS thread stalls collected at runtime.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of components to return (default: 10)"),
        interactionName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional interaction tag to filter telemetry events"),
      }),
    },
    async ({ limit, interactionName }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            store.getHotspots(limit ?? 10, interactionName),
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerTool(
    "take_perf_snapshot",
    {
      description:
        "Save the current runtime performance summary under a named snapshot (e.g., 'before' or 'after') for later comparison.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .describe("Snapshot name, e.g. 'before' or 'after'"),
        resetAfter: z
          .boolean()
          .optional()
          .describe(
            "Clear live telemetry buffer right after saving the snapshot",
          ),
        interactionName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional interaction tag to scope this snapshot"),
      }),
    },
    async ({ name, resetAfter, interactionName }) => {
      const snapshot = store.takeSnapshot(
        name,
        resetAfter ?? false,
        interactionName,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
      };
    },
  );

  server.registerTool(
    "compare_perf_snapshots",
    {
      description:
        "Compare two named runtime performance snapshots (before vs after) and report PASS, FAIL, or INSUFFICIENT_DATA with actionable recommendations.",
      inputSchema: z.object({
        beforeName: z.string().min(1).describe("Baseline snapshot name"),
        afterName: z.string().min(1).describe("Post-fix snapshot name"),
        budget: PerfBudgetSchema.optional().describe(
          "Optional performance budget thresholds (defaults: maxAvgRenderMs=16.6, maxStallMs=50, maxRenderRegressionPercent=10, maxDurationRegressionPercent=10)",
        ),
      }),
    },
    async ({ beforeName, afterName, budget }) => {
      try {
        const diff = store.compareSnapshots(beforeName, afterName, budget);
        return {
          content: [{ type: "text", text: JSON.stringify(diff, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "compare_perf_snapshot_groups",
    {
      description:
        "Compare multiple baseline snapshots against multiple post-fix snapshots using median aggregation to filter out GC and emulator timing noise.",
      inputSchema: z.object({
        beforeNames: z
          .array(z.string().min(1))
          .min(1)
          .describe("List of baseline snapshot names, e.g. ['b1','b2','b3']"),
        afterNames: z
          .array(z.string().min(1))
          .min(1)
          .describe("List of post-fix snapshot names, e.g. ['a1','a2','a3']"),
        budget: PerfBudgetSchema.optional().describe(
          "Optional performance budget thresholds",
        ),
      }),
    },
    async ({ beforeNames, afterNames, budget }) => {
      try {
        const diff = store.compareSnapshotGroups(
          beforeNames,
          afterNames,
          budget,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(diff, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "list_perf_snapshots",
    {
      description:
        "List saved runtime performance snapshots and their summary event counts.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(store.listSnapshots(), null, 2),
        },
      ],
    }),
  );

  server.registerTool(
    "clear_perf_telemetry",
    {
      description:
        "Clear live runtime render and JS stall events (optionally scoped to one interactionName) while keeping saved snapshots intact.",
      inputSchema: z.object({
        interactionName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional interaction tag to clear selectively"),
      }),
    },
    async ({ interactionName }) => {
      store.clearLiveEvents(interactionName);
      return {
        content: [
          {
            type: "text",
            text: interactionName
              ? `Live telemetry cleared for interaction "${interactionName}".`
              : "Live telemetry buffer cleared.",
          },
        ],
      };
    },
  );

  server.registerTool(
    "android_list_devices",
    {
      description:
        "List connected Android devices/emulators via adb devices along with the active foregroundPackage and foregroundActivity.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const devices = await listAndroidDevicesWithForeground();
        return {
          content: [{ type: "text", text: JSON.stringify({ devices }, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_setup_reverse",
    {
      description:
        "Forward a TCP port from an Android emulator/USB device back to localhost via adb reverse so __DEV__ runtime telemetry reaches the MCP HTTP collector.",
      inputSchema: z.object({
        port: z
          .number()
          .int()
          .min(1)
          .max(65535)
          .optional()
          .describe(`TCP port to reverse (default: ${DEFAULT_COLLECTOR_PORT})`),
        serial: z
          .string()
          .optional()
          .describe("Optional adb device serial if multiple devices are attached"),
      }),
    },
    async ({ port, serial }) => {
      try {
        const result = await setupAdbReverse(
          port ?? DEFAULT_COLLECTOR_PORT,
          serial,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_tap",
    {
      description:
        "Tap a screen coordinate on a connected Android device/emulator via adb shell input tap to automate performance test flows.",
      inputSchema: z.object({
        x: z.number().int().min(0).max(20000),
        y: z.number().int().min(0).max(20000),
        serial: z.string().optional(),
      }),
    },
    async ({ x, y, serial }) => {
      try {
        const result = await tapAndroid(x, y, serial);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_swipe",
    {
      description:
        "Perform a swipe gesture on a connected Android device/emulator via adb shell input swipe (e.g. to reproduce scroll_feed).",
      inputSchema: z.object({
        x1: z.number().int().min(0).max(20000),
        y1: z.number().int().min(0).max(20000),
        x2: z.number().int().min(0).max(20000),
        y2: z.number().int().min(0).max(20000),
        durationMs: z.number().int().min(1).max(10000).optional(),
        serial: z.string().optional(),
      }),
    },
    async ({ x1, y1, x2, y2, durationMs, serial }) => {
      try {
        const result = await swipeAndroid(
          x1,
          y1,
          x2,
          y2,
          durationMs ?? 300,
          serial,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "analyze_bundle_size",
    {
      description:
        "Analyze a Metro source map (.map) or JS bundle file and report total size plus top heaviest node_modules packages.",
      inputSchema: z.object({
        filePath: z
          .string()
          .describe("Absolute path to a .map source map or JS bundle file"),
        topN: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of packages to return (default: 10)"),
      }),
    },
    async ({ filePath, topN }) => {
      try {
        const result = await analyzeBundleFile(filePath, topN ?? 10);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "scan_secrets_exposure",
    {
      description:
        "Scan React Native source/config files for accidentally hardcoded API keys, tokens, or private keys that would leak inside the APK/IPA bundle. Values are masked.",
      inputSchema: z.object({
        targetPath: z
          .string()
          .describe("Absolute path to a file or directory to scan"),
        maxFindings: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of findings to return (default: 50)"),
      }),
    },
    async ({ targetPath, maxFindings }) => {
      try {
        const result = await scanSecretsInPath(targetPath, maxFindings ?? 50);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "profile_scroll",
    {
      description:
        "First measurement for a general Android performance check on the open screen. Record Hermes JS and Android frames during the same swipes. Use before to save a named baseline, then after on the same screen to compare.",
      inputSchema: ScrollOptions,
    },
    async (options) => {
      try {
        const report = await profileScroll(options);
        return { content: [{ type: "text", text: JSON.stringify(report) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: String(err) }],
        };
      }
    },
  );

  server.registerTool(
    "correlate_js_and_android",
    {
      description:
        "Correlate live JS telemetry (renders, stalls, broken memo) with Android adb gfxinfo/meminfo metrics to classify a bottleneck as healthy, js-bound, ui-or-gpu-bound, mixed, or insufficient-data.",
      inputSchema: z.object({
        packageName: z
          .string()
          .min(1)
          .describe("Android applicationId, e.g. com.example.app"),
        interactionName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional interaction tag to scope JS telemetry"),
        serial: z
          .string()
          .optional()
          .describe("Optional adb device serial if multiple devices are attached"),
      }),
    },
    async ({ packageName, interactionName, serial }) => {
      try {
        const android = await getAndroidPerfSnapshot(packageName, serial, false);
        const jsSummary = store.computeSummary(interactionName);
        const report = correlateJsAndAndroid(
          jsSummary,
          android.gfx,
          android.memory,
          packageName,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "check_memory_leak",
    {
      description:
        "Analyze a sequence of memory snapshots (at least 3 cycles, e.g. from android_get_perf_snapshot across screen open/close loops) to detect likely memory leaks.",
      inputSchema: z.object({
        samples: z
          .array(
            z.object({
              label: z.string().optional(),
              totalPssMb: z.number().nonnegative(),
              javaHeapMb: z.number().nonnegative().nullable().optional(),
              nativeHeapMb: z.number().nonnegative().nullable().optional(),
              graphicsMb: z.number().nonnegative().nullable().optional(),
            }),
          )
          .min(3)
          .describe("Ordered list of memory samples across open/close cycles"),
      }),
    },
    async ({ samples }) => {
      try {
        const report = analyzeMemoryTrend(samples);
        return {
          content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_stress_scroll",
    {
      description:
        "Reset gfxinfo, run N automated swipes across a running Android screen (auto-sized via wm size), sample CPU %, and return frame jank + PSS memory delta with a SMOOTH/MODERATE_JANK/JANKY/INSUFFICIENT_DATA verdict.",
      inputSchema: z.object({
        packageName: z
          .string()
          .min(1)
          .describe("Android applicationId, e.g. com.example.app"),
        swipes: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Number of swipes to perform (default: 8)"),
        direction: z
          .enum(["down", "up", "alternate"])
          .optional()
          .describe("Swipe direction (default: alternate)"),
        swipeDurationMs: z
          .number()
          .int()
          .min(50)
          .max(3000)
          .optional()
          .describe("Duration of each swipe in ms (default: 300)"),
        pauseMs: z
          .number()
          .int()
          .min(0)
          .max(5000)
          .optional()
          .describe("Pause between swipes in ms (default: 200)"),
        serial: z
          .string()
          .optional()
          .describe("Optional adb device serial if multiple devices are attached"),
      }),
    },
    async (args) => {
      try {
        const result = await stressScrollAndroid(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_get_perf_snapshot",
    {
      description:
        "Collect zero-code Android frame/jank (gfxinfo) and RAM/PSS (meminfo) metrics via adb dumpsys for a running app package.",
      inputSchema: z.object({
        packageName: z
          .string()
          .min(1)
          .describe("Android applicationId, e.g. com.example.app"),
        serial: z
          .string()
          .optional()
          .describe("Optional adb device serial if multiple devices are attached"),
        resetGfx: z
          .boolean()
          .optional()
          .describe("Reset gfxinfo counters before reading (default: false)"),
      }),
    },
    async ({ packageName, serial, resetGfx }) => {
      try {
        const snapshot = await getAndroidPerfSnapshot(
          packageName,
          serial,
          resetGfx ?? false,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_measure_cold_start",
    {
      description:
        "Force-stop an Android app and measure cold start TotalTime/WaitTime via adb shell am start -W.",
      inputSchema: z.object({
        packageName: z
          .string()
          .min(1)
          .describe("Android applicationId, e.g. com.example.app"),
        activityName: z
          .string()
          .optional()
          .describe("Launcher activity name (default: .MainActivity)"),
        serial: z
          .string()
          .optional()
          .describe("Optional adb device serial if multiple devices are attached"),
      }),
    },
    async ({ packageName, activityName, serial }) => {
      try {
        const result = await measureAndroidColdStart(
          packageName,
          activityName ?? ".MainActivity",
          serial,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "distill_cpu_profile",
    {
      description:
        "Distill a large Hermes/Chrome .cpuprofile JSON file into a compact summary of the top self-time hot functions for low-token LLM analysis.",
      inputSchema: z.object({
        filePath: z
          .string()
          .describe("Absolute path to a .cpuprofile JSON file"),
        topN: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Number of hottest functions to return (default: 10)"),
        includeInternal: z
          .boolean()
          .optional()
          .describe("Include (idle), (root), and GC frames (default: false)"),
      }),
    },
    async ({ filePath, topN, includeInternal }) => {
      try {
        const summary = await distillCpuProfileFile(
          filePath,
          topN ?? 10,
          includeInternal ?? false,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "android_leak_cycle",
    {
      description:
        "Run an automated Android open/back screen leak test (tap -> back -> optional am send-trim-memory -> meminfo) across N cycles and return an analyzeMemoryTrend verdict.",
      inputSchema: z.object({
        packageName: z
          .string()
          .min(1)
          .describe("Android applicationId, e.g. com.example.app"),
        openX: z.number().int().min(0).max(20000),
        openY: z.number().int().min(0).max(20000),
        cycles: z
          .number()
          .int()
          .min(3)
          .max(20)
          .optional()
          .describe("Number of open/back cycles (default: 5)"),
        settleMs: z
          .number()
          .int()
          .min(100)
          .max(10000)
          .optional()
          .describe("Delay after opening/closing in ms (default: 800)"),
        triggerTrimMemory: z
          .boolean()
          .optional()
          .describe("Attempt am send-trim-memory RUNNING_LOW before sampling (default: true)"),
        serial: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        const result = await runAndroidLeakCycle(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerTool(
    "capture_hermes_cpu_profile",
    {
      description:
        "Connect directly to Hermes/Metro CDP (default http://127.0.0.1:8081/json/list), record a live CPU profile for durationMs, and distill it into top self-time functions.",
      inputSchema: z.object({
        metroHost: z
          .string()
          .optional()
          .describe("Loopback host (default: 127.0.0.1)"),
        metroPort: z
          .number()
          .int()
          .min(1)
          .max(65535)
          .optional()
          .describe("Metro port (default: 8081)"),
        wsUrl: z
          .string()
          .optional()
          .describe("Optional explicit CDP WebSocket URL"),
        durationMs: z
          .number()
          .int()
          .min(500)
          .max(30000)
          .optional()
          .describe("Profiling duration in ms (default: 5000)"),
        topN: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Number of hottest functions to return (default: 10)"),
        includeInternal: z
          .boolean()
          .optional()
          .describe("Include (idle), (root), and GC frames (default: false)"),
        savePath: z
          .string()
          .optional()
          .describe("Optional absolute path to save the raw .cpuprofile JSON"),
      }),
    },
    async (args) => {
      try {
        const result = await captureHermesCpuProfile(args);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }
    },
  );

  server.registerPrompt(
    "rn_perf_audit",
    {
      title: "React Native Performance Audit (Measure -> Diagnose -> Fix -> Verify)",
      description:
        "Evidence-driven React Native performance workflow that prevents blind memoization and enforces before/after budget verification.",
      argsSchema: z.object({
        targetPath: z
          .string()
          .optional()
          .describe("Optional file or directory to scan"),
        packageName: z
          .string()
          .optional()
          .describe("Optional Android applicationId for live adb metrics"),
        interactionName: z
          .string()
          .optional()
          .describe("Optional interaction tag (e.g. scroll_feed)"),
      }),
    },
    ({ targetPath, packageName, interactionName }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              "Run an evidence-driven React Native performance audit following Measure -> Diagnose -> Fix -> Verify:",
              "1. Do NOT add speculative useMemo/useCallback/React.memo without runtime proof.",
              targetPath
                ? `2. Run scan_static_antipatterns(targetPath: "${targetPath}", compact: true) and check reactCompiler.enabled.`
                : "2. Run scan_static_antipatterns(compact: true) on the target screen/module and check reactCompiler.enabled.",
              packageName
                ? `3. On Android (${packageName}), for scrolling, run profile_scroll with phase before and a named baseline on the target screen. For startup use android_measure_cold_start.`
                : "3. Capture baseline live telemetry via get_perf_hotspots and take_perf_snapshot(name: 'before', resetAfter: true).",
              interactionName
                ? `4. Scope live telemetry and snapshots to interactionName: "${interactionName}".`
                : "4. Scope live telemetry to a consistent interactionName if available.",
              packageName
                ? "5. After a scroll fix, restore the screen and run profile_scroll with phase after and the same baseline. Report incomplete evidence explicitly."
                : "5. After a targeted fix, re-run the flow and compare snapshots. Report PASS, FAIL, or INSUFFICIENT_DATA.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "rn_pr_perf_check",
    {
      title: "React Native PR Performance & Secrets Gate",
      description:
        "Low-token PR review scanning only changed git files for performance anti-patterns and exposed client secrets.",
      argsSchema: z.object({
        repoPath: z.string().describe("Absolute path to the git repository"),
        baseRef: z
          .string()
          .optional()
          .describe("Optional git base ref (e.g. origin/main)"),
      }),
    },
    ({ repoPath, baseRef }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Review the pending React Native changes in "${repoPath}" for performance and secret regressions:`,
              baseRef
                ? `1. Run scan_git_diff(repoPath: "${repoPath}", baseRef: "${baseRef}", compact: true).`
                : `1. Run scan_git_diff(repoPath: "${repoPath}", compact: true).`,
              `2. Run scan_secrets_exposure(targetPath: "${repoPath}").`,
              "3. Respect reactCompiler.enabled (do not flag redundant memoization when enabled).",
              "4. Summarize high/medium findings with concrete, minimal fix suggestions.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "rn_leak_hunt",
    {
      title: "Android Memory Leak Hunt",
      description:
        "Automate repeated open/close screen cycles on Android and classify PSS memory growth.",
      argsSchema: z.object({
        packageName: z
          .string()
          .describe("Android applicationId (e.g. com.example.app)"),
        openX: z.string().optional().describe("Optional tap X coordinate"),
        openY: z.string().optional().describe("Optional tap Y coordinate"),
      }),
    },
    ({ packageName, openX, openY }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Investigate potential memory leaks in Android app "${packageName}":`,
              openX && openY
                ? `1. Run android_leak_cycle(packageName: "${packageName}", openX: ${openX}, openY: ${openY}, cycles: 5).`
                : `1. Verify the device with android_list_devices, identify the screen navigation target coordinates, and run android_leak_cycle(packageName: "${packageName}", cycles: 5).`,
              "2. Inspect the returned analyzeMemoryTrend verdict (LIKELY_LEAK / MONITOR / STABLE) and heap deltas.",
              "3. If LIKELY_LEAK, run scan_static_antipatterns(compact: true) to check use-effect-missing-cleanup and retained listeners/timers.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
