# react-native-perf-mcp

**An evidence-driven React Native performance platform for AI coding agents.**

Classic linters cannot see runtime slowness, and human-facing profilers emit megabytes of raw trace data that overwhelm LLM context windows. `react-native-perf-mcp` gives coding agents (Antigravity, Cursor, Claude Code, etc.) a low-token, closed-loop workflow:

**Measure → Diagnose → Fix → Verify (`PASS` / `FAIL` / `INSUFFICIENT_DATA`)**

![Closed-loop workflow demo](docs/assets/closed-loop-demo.gif)

---

## Why This Exists

- **No blind memoization:** Prevents AI-generated `useMemo` / `useCallback` / `React.memo` slop unless runtime telemetry proves a bottleneck.
- **Built for LLM token budgets:** Groups repeated AST findings (`compact: true`) and distills multi-thousand-node `.cpuprofile` traces down to a few hundred tokens.
- **Zero-native runtime collector:** Pure JS/TS, zero runtime dependencies (no `zod` in your app bundle), strictly `__DEV__`-only, safe in both Expo and bare React Native projects.
- **Zero-code Android metrics:** Reads real frame jank (`gfxinfo`), memory (`meminfo`), and cold start (`am start -W`) directly through `adb`.
- **Objective merge/verify gate:** Compares named `before` / `after` snapshots against configurable performance budgets and returns actionable recommendations.

---

## Architecture

```mermaid
flowchart LR
  RN["React Native App (__DEV__)"] -->|POST /telemetry batch| HTTP["HTTP Collector (127.0.0.1:43127)"]
  HTTP --> Store["TelemetryStore (in-memory, max 5,000 events)"]
  ADB["Android Device / Emulator (adb)"] -->|execFile dumpsys / am start -W| MCP
  SRC["TS / TSX Source Files"] -->|TypeScript Compiler API| AST["AST Static Analyzer (16 rules)"]
  CPU[".cpuprofile Trace File"] -->|Self-time Aggregation| Distiller["Trace Distiller"]
  Store --> MCP["MCP Server (stdio, @modelcontextprotocol/server v2)"]
  AST --> MCP
  Distiller --> MCP
  MCP <-->|JSON-RPC over stdio| Agent["AI Coding Agent"]
```

### Monorepo Packages

| Package | Purpose | Key Exports / Modules |
| --- | --- | --- |
| [`packages/shared`](packages/shared) | Shared Zod schemas & TypeScript contracts | `RenderEventSchema`, `JsStallEventSchema`, `TelemetryBatchSchema`, `PerfBudgetSchema`, `DEFAULT_COLLECTOR_PORT` (`43127`) |
| [`packages/mcp-server`](packages/mcp-server) | Stdio MCP server + HTTP collector + analyzers | `createServer`, `TelemetryStore`, `startHttpCollector`, `scanPath`, `groupFindingsByRule`, `getAndroidPerfSnapshot`, `measureAndroidColdStart`, `distillCpuProfileFile` |
| [`packages/runtime`](packages/runtime) | Zero-native, `__DEV__`-only telemetry collector | `initPerfCollector`, `TelemetryClient`, `PerfProfiler`, `startJsStallMonitor`, `usePropDiffTracker`, `getChangedPropNames`, `setActiveInteraction` |
| [`skills/rn-performance/SKILL.md`](skills/rn-performance/SKILL.md) | Anti-slop agent workflow rules | Bans speculative memoization; enforces baseline capture and `PASS`/`FAIL` verification |

---

## Measured Performance & Token Efficiency

All numbers below were measured locally on Node `v26.15.0` against the compiled `dist/` bundles (using `Buffer.byteLength / 4` as a rough token estimate):

![Measured token compression](docs/assets/token-efficiency.gif)

| Workload | Fixture | Execution Time | Raw Output | Compact / Distilled | Reduction |
| --- | --- | ---: | ---: | ---: | ---: |
| `scan_static_antipatterns` | 12 TSX screens, 132 findings (60 high / 36 med / 36 low) | `22.77 ms` | `49,728 B` (~`12,432` tokens) | `6,105 B` (~`1,527` tokens) | **-87.7%** |
| `distill_cpu_profile` | 2,500 nodes, 60,000 samples (synthetic Hermes-style trace) | `5.89 ms` | `685,481 B` (~`171,371` tokens) | `831 B` (~`208` tokens) | **-99.88%** |

### Budget Gate Verification Output (Synthetic `scroll_feed` Scenario)

Running `TelemetryStore.compareSnapshots("before", "after")` with default thresholds (`maxAvgRenderMs: 16.6`, `maxStallMs: 50`, `maxRenderRegressionPercent: 10`, `maxDurationRegressionPercent: 10`):

| Metric | Before | After | Delta | Threshold | Status |
| --- | ---: | ---: | ---: | ---: | :---: |
| Total renders | `13` | `5` | **-61.54%** | `<= +10%` | PASS |
| Total render duration | `292.6 ms` | `26.5 ms` | **-90.94%** | `<= +10%` | PASS |
| Worst avg render | `23.0 ms` | `6.1 ms` | `-16.9 ms` | `<= 16.6 ms` | PASS |
| JS thread stalls | `1` (`92 ms`) | `0` (`0 ms`) | `-92 ms` | `<= 50 ms` | PASS |

> **Transparency note:** The `scroll_feed` runtime telemetry scenario, 12-screen TSX scan fixture, and `.cpuprofile` trace used above are synthetic local fixtures executed directly against the real compiled analyzers and store in `packages/mcp-server/dist/`.

### Anonymized Real-App Scan (200 Files, Read-Only)

Measured read-only against a real production React Native repository (app name, file paths, and screen names omitted for privacy):

| Tool | Scope | Time | Raw Output | Compact Output | Findings |
| --- | --- | ---: | ---: | ---: | --- |
| `scan_static_antipatterns` | `200` files (`truncated: true`, `reactCompiler: false`) | `1,315.55 ms` | `20,153 B` (~`5,039` tokens) | `2,537 B` (~`635` tokens, **-87.4%**) | `52` total (`15` high / `1` med / `36` low) |
| `scan_secrets_exposure` | `200` files | `237.07 ms` | masked JSON | — | `4` `hardcoded-secret-assignment` leads |

Top AST rule distribution (real app, anonymized):

| Rule | Severity | Count |
| --- | :---: | ---: |
| `scrollview-map-list` | `high` | `11` |
| `use-effect-sync-set-state` | `high` | `3` |
| `flatlist-inline-render-item` | `high` | `1` |
| `flatlist-missing-key-extractor` | `medium` | `1` |
| `console-log-statement` | `low` | `23` |
| `inline-object-style-prop` | `low` | `11` |
| `jsx-prop-spreading` | `low` | `2` |

### Anonymized Live Android Emulator Test (Read-Only)

Measured live on an Android `x86_64` emulator (Android 17 / API 37, `1080×2400`) against a real React Native app (app name, package name, and device serial omitted for privacy) using the compiled `measureAndroidColdStart` and `stressScrollAndroid` functions (`swipes: 8`, `direction: "alternate"`, `swipeDurationMs: 300`, `pauseMs: 200`):

| Tool | Metric | Measured Value |
| --- | --- | ---: |
| `android_measure_cold_start` | `LaunchState` | `COLD` |
| `android_measure_cold_start` | `TotalTime` / `WaitTime` | `846 ms` / `851 ms` |
| `android_stress_scroll` | Verdict | `MODERATE_JANK` |
| `android_stress_scroll` | Frames (`total` / `janky` / `jankPercent`) | `304` / `14` / **`4.61%`** |
| `android_stress_scroll` | Frame percentiles (`p50` / `p90` / `p95` / `p99`) | `20` / `25` / **`28`** / `32 ms` |
| `android_stress_scroll` | `missedVsync` / `slowUiThread` | `0` / `0` |
| `android_stress_scroll` | CPU `%` (`avg` / `max`, 4 samples) | **`20.83%`** / `24%` |
| `android_stress_scroll` | Memory `TOTAL PSS` (`before` → `after`, `Δ`) | `185.18 MB` → `189.03 MB` (**`+3.85 MB`**) |

> **Transparency note:** Single-run emulator measurement (debug/dev build, no code change applied yet). Notice that `verdict` is `MODERATE_JANK` because `p95` (`28 ms`) exceeds the `16.6 ms` 60fps budget even though `jankPercent` (`4.61%`) stays below `5%`. A `before`/`after` emulator delta can be added after an optimization pass on the same screen.

---

## Quick Start

### 1. Build the Monorepo

```bash
pnpm install
pnpm -r build
```

### 2. Configure Your AI Agent (MCP)

Copy [`mcp_config.example.json`](mcp_config.example.json) into your agent's MCP config (for example `.agents/mcp_config.json`, which is gitignored) and replace the placeholder path with the absolute path to `packages/mcp-server/dist/stdio.js`:

```json
{
  "mcpServers": {
    "rn-perf-mcp": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/react-native-perf-mcp/packages/mcp-server/dist/stdio.js"
      ]
    }
  }
}
```

### 3. Attach the `__DEV__` Runtime Collector (Optional)

Required only for live JS render & stall telemetry (`get_perf_hotspots`, `take_perf_snapshot`, `compare_perf_snapshots`). Android `adb`, AST scanning, and `.cpuprofile` distillation work with zero app code changes.

```ts
import {
  PerfProfiler,
  initPerfCollector,
  setActiveInteraction,
  startJsStallMonitor,
  usePropDiffTracker,
} from "@ismkerem/react-native-perf-mcp-runtime";

initPerfCollector({
  appName: "com.example.app", // Match the Android applicationId for correlate_js_and_android.
  maxBatchSize: 50,
  flushIntervalMs: 2000,
});

const stopStallMonitor = startJsStallMonitor({
  intervalMs: 100,
  thresholdMs: 50,
  maxStallGapMs: 5000,
  screenName: "FeedScreen",
  isPaused: () => AppState.currentState !== "active",
});

setActiveInteraction("scroll_feed");
```

#### Android Emulator / Physical Device Connection

On Android, `127.0.0.1` inside the emulator or phone refers to the device itself rather than your computer. Either run:

```bash
adb reverse tcp:43127 tcp:43127
```

or pass the emulator host loopback address explicitly:

```ts
initPerfCollector({
  endpoint: "http://10.0.2.2:43127/telemetry",
});
```

- **Production-safe:** When `globalThis.__DEV__ !== true`, `TelemetryClient` never starts timers and `record()` is a strict no-op.
- **Fault-tolerant & bounded:** Uses an `AbortController` timeout (`3s`), caps the offline queue (`maxQueueSize: 1000`), re-queues failed batches on network/5xx errors, and sanitizes `NaN`/negative durations.
- **StrictMode-safe:** `usePropDiffTracker` updates its previous-props ref inside `useEffect` so React 18/19 double-renders in `__DEV__` do not swallow prop changes.
- **Zero JSX requirement:** `PerfProfiler` uses `React.createElement` internally so no extra Babel/JSX config is needed.
- **Localhost only:** The collector binds strictly to `127.0.0.1:43127` (override port with `RN_PERF_PORT`).

---

## MCP Tool Reference (24 Tools)

| Tool | Inputs (defaults) | Description |
| --- | --- | --- |
| `ping_rn_perf` | `message?` | Verify MCP server connectivity and echo an optional message |
| `scan_static_antipatterns` | `targetPath`, `maxFindings?` (`25`), `compact?` (`false`) | AST scan of a file or directory (max 200 files); detects React Compiler and supports `compact: true` grouping |
| `scan_git_diff` | `repoPath`, `baseRef?`, `compact?` (`true`) | Scan only changed/untracked JS/TS files in a git repo for low-token PR & pre-commit checks |
| `get_perf_hotspots` | `limit?` (`10`), `interactionName?` | Return top N most expensive runtime components, broken memoization counts, custom `perf_mark` stats, and JS stalls |
| `take_perf_snapshot` | `name`, `resetAfter?` (`false`), `interactionName?` | Save current live telemetry summary under a named snapshot (persisted to `.rn-perf/snapshots.json`) |
| `list_perf_snapshots` | `{}` | List all saved snapshots and their event counts |
| `compare_perf_snapshots` | `beforeName`, `afterName`, `budget?` | Compute component & overall deltas, evaluate `PASS`/`FAIL` budget checks, and emit recommendations |
| `compare_perf_snapshot_groups` | `beforeNames`, `afterNames`, `budget?` | Multi-run **median** comparison across snapshot groups to filter GC/emulator timing noise |
| `clear_perf_telemetry` | `interactionName?` | Clear live render/stall/mark events (all or one interaction) while preserving saved snapshots |
| `android_list_devices` | `{}` | List connected Android devices and emulators via `adb devices` |
| `android_setup_reverse` | `port?` (`43127`), `serial?` | Run `adb reverse tcp:<port> tcp:<port>` so emulators/USB devices reach the local collector |
| `android_tap` | `x`, `y`, `serial?` | Tap a coordinate via `adb shell input tap` to automate test flows |
| `android_swipe` | `x1`, `y1`, `x2`, `y2`, `durationMs?` (`300`), `serial?` | Swipe via `adb shell input swipe` (e.g. reproduce `scroll_feed`) |
| `android_stress_scroll` | `packageName`, `swipes?` (`8`), `direction?` (`alternate`), `swipeDurationMs?` (`300`), `pauseMs?` (`200`), `serial?` | Reset `gfxinfo`, run automated swipes (auto-sized via `wm size`), sample CPU `%`, and return jank + PSS delta verdict (`SMOOTH`/`MODERATE_JANK`/`JANKY`/`INSUFFICIENT_DATA`) |
| `android_get_perf_snapshot` | `packageName`, `serial?`, `resetGfx?` (`false`) | Run `adb shell dumpsys gfxinfo` + `meminfo` in parallel via `execFile` |
| `android_measure_cold_start` | `packageName`, `activityName?` (`.MainActivity`), `serial?` | Force-stop app and measure `TotalTime` / `WaitTime` via `adb shell am start -W` |
| `distill_cpu_profile` | `filePath`, `topN?` (`10`), `includeInternal?` (`false`) | Distill a Hermes/Chrome `.cpuprofile` JSON file into top self-time functions |
| `capture_hermes_cpu_profile` | `metroHost?` (`127.0.0.1`), `metroPort?` (`8081`), `wsUrl?`, `durationMs?` (`5000`), `topN?` (`10`), `savePath?` | Record a live CPU profile directly from Hermes CDP and distill it automatically |
| `analyze_bundle_size` | `filePath`, `topN?` (`10`) | Analyze a Metro `.map` source map or JS bundle file and list top heaviest packages |
| `scan_secrets_exposure` | `targetPath`, `maxFindings?` (`50`) | Scan client source/config files for exposed API keys/tokens (values are masked) |
| `profile_scroll` | `packageName`, `baseline`, `phase` (before/after), `serial?`, `runs?`, `swipes?`, `metroPort?`, budgets | Capture matched Android frames and Hermes CPU samples and compare a named baseline |
| `correlate_js_and_android` | `packageName`, `interactionName?`, `serial?` | Summarize live JS telemetry and cumulative Android counters. Reports `insufficient-data` for incomplete evidence. Use `profile_scroll` for synchronized measurements |
| `check_memory_leak` | `samples` (`>= 3`) | Analyze memory trend across open/close cycles (`LIKELY_LEAK` / `MONITOR` / `STABLE`) |
| `android_leak_cycle` | `packageName`, `openX`, `openY`, `cycles?` (`5`), `settleMs?` (`800`), `triggerTrimMemory?` (`true`), `serial?` | Automate open/back cycles with `am send-trim-memory`, sample `meminfo`, and return a leak verdict |

### Built-in MCP Prompts (3 Prompts)

Even without installing `skills/rn-performance/SKILL.md`, any MCP client can invoke these built-in prompts directly:

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `rn_perf_audit` | `targetPath?`, `packageName?`, `interactionName?` | Run the closed-loop Measure → Diagnose → Fix → Verify audit without speculative memoization |
| `rn_pr_perf_check` | `repoPath`, `baseRef?` | Low-token PR gate combining `scan_git_diff` and `scan_secrets_exposure` |
| `rn_leak_hunt` | `packageName`, `openX?`, `openY?` | Automate Android open/close cycles via `android_leak_cycle` and diagnose memory leaks |

### Compare the same Android scroll before and after a change

Open the target list on a connected Android device. Start Metro with a debuggable Hermes app for JS CPU samples. Use Node 22+ and install Android platform-tools. The CLI finds `adb` on PATH or under `ANDROID_HOME` / `ANDROID_SDK_ROOT`. The scroll command works without the optional React telemetry collector.

```bash
node packages/mcp-server/dist/stdio.js profile scroll --package com.example.app --baseline feed --phase before
# Apply the change and restore the same screen, data and starting scroll position.
node packages/mcp-server/dist/stdio.js profile scroll --package com.example.app --baseline feed --phase after
```

In an MCP client call `profile_scroll` with `{"packageName":"com.example.app","baseline":"feed","phase":"before"}`, then change `phase` to `after`. Both entry points read the baseline from `.rn-perf/scroll` under the current directory. Set `RN_PERF_SCROLL_DIR` to a shared absolute directory when the CLI and MCP client use different working directories. The before phase replaces the named baseline after capture, including captures with insufficient data.

Each phase runs three sets of eight alternating swipes by default. Use `--runs`, `--swipes`, `--serial` or `--metro-port` as needed. The profiler verifies the package and device using a temporary, exclusive ADB reverse mapping on device port 43128. It starts Hermes sampling and resets Android frame counters before the first swipe, then stops sampling and reads frame counters after the last one. Each run reports frame count, jank percentage, p95 frame time, PSS change and the highest self-time JS functions. JS milliseconds per swipe sums sampled function time and excludes the profiler's idle, program, root and GC entries.

`PASS` means both median increases are within the configured regression budgets. The defaults allow +2 percentage points of jank and +5 sampled JS milliseconds per swipe. Configure them with `--max-jank-increase-pp` and `--max-js-increase-ms-per-swipe`, or `maxJankIncreasePp` and `maxJsIncreaseMsPerSwipe` in MCP. The report includes every run. Use the same device, activity, screen size, Android build mode, run count and swipe count in both phases.

Every run needs at least 10 Android frames with jank and p95 measurements and 10 timed JS samples. An unavailable Metro target or an incompatible run gives `INSUFFICIENT_DATA` and preserves the measurements that were collected. CLI exit codes are 0 for a complete baseline or pass, 1 for a regression or command error, and 2 for insufficient evidence.

### Standalone CLI / CI Mode

The same binary can run without an LLM in GitHub Actions or pre-commit hooks:

```bash
# Scan only git-changed files and fail CI on high-severity findings or exposed secrets
node packages/mcp-server/dist/stdio.js scan . --diff --secrets --fail-on high

# Emit compact JSON for custom CI scripts
node packages/mcp-server/dist/stdio.js scan ./src --json --fail-on medium
```

### Default Performance Budget (`compare_perf_snapshots`)

Each compared snapshot needs measured React renders and a tick from `startJsStallMonitor` at or below the requested stall threshold. The monitor reports its first active tick and periodic coverage while running. Missing coverage (including older snapshots without ticks), mixed runtime sessions inside one snapshot and mismatched interactions return `INSUFFICIENT_DATA`. Update both runtime and server, then recapture these runs.

| Field | Default | Meaning |
| --- | ---: | --- |
| `maxAvgRenderMs` | `16.6` | 60 FPS single-frame budget for the slowest component's average render |
| `maxStallMs` | `50` | Maximum allowed single JS thread stall |
| `maxRenderRegressionPercent` | `10` | Maximum allowed `%` increase in total render count vs baseline |
| `maxDurationRegressionPercent` | `10` | Maximum allowed `%` increase in total render duration vs baseline |
| `maxTotalRenders` | *(optional)* | Optional hard cap on total render count |

---

## Static AST Rules (16 Rules)

Findings from `scan_static_antipatterns` are **investigation leads**, not proof of runtime slowness.

| Rule ID | Severity | What It Detects |
| --- | :---: | --- |
| `flatlist-inline-render-item` | `high` | Inline arrow/function passed to `renderItem`, `renderSectionHeader`, or `renderSectionFooter` on virtualized lists (`FlatList`, `FlashList`, `LegendList`, `SectionList`, `VirtualizedList`, `Animated.*`) |
| `flatlist-nested-in-scrollview` | `high` | Virtualized list nested inside a `ScrollView` (disables virtualization) |
| `list-inline-data-literal` | `high` | Inline array literal (`data={[...]}`) passed to a virtualized list |
| `scrollview-map-list` | `high` | `Array.map()` inside a `ScrollView` (unvirtualized list; excludes event handlers & `.join()`) |
| `context-provider-inline-value` | `high` | Inline object literal passed to `*.Provider` `value` |
| `zustand-unscoped-store-hook` | `high` | `use*Store()` called with no selector argument |
| `use-effect-sync-set-state` | `high` | Unconditional `set*()` call inside `useEffect` / `React.useEffect` (excludes `setTimeout`/`setNativeProps`/etc.) |
| `use-effect-missing-cleanup` | `high` | `useEffect` registers `addEventListener`, `setInterval`, or `subscribe` without returning a cleanup function |
| `animated-missing-native-driver` | `high` | `Animated.timing/spring/decay()` with missing or `false` `useNativeDriver` |
| `flatlist-missing-key-extractor` | `medium` | Virtualized list missing `keyExtractor` (when no spread props; skips `LegendList`) |
| `list-inline-component-prop` | `medium` | Inline function passed to `ListHeaderComponent` / `ListFooterComponent` / `ListEmptyComponent` / `ItemSeparatorComponent` |
| `heavy-barrel-import` | `medium` | Default/namespace import of `lodash`/`moment`, or named import from `lodash` |
| `reanimated-run-on-js-import` | `medium` | Importing `runOnJS` from `react-native-reanimated` |
| `inline-object-style-prop` | `low` | Inline object literal passed to `style` or `contentContainerStyle` prop |
| `jsx-prop-spreading` | `low` | `<Component {...props} />` prop forwarding that can obscure prop drilling and break memoization |
| `console-log-statement` | `low` | `console.log()` calls left in source code |

---

## HTTP Collector Endpoints

The MCP server runs an embedded HTTP server on `http://127.0.0.1:43127` (configurable via `RN_PERF_PORT`):

- `GET /health` → `{ status: "ok", port, counts: { renders, stalls, snapshots } }`
- `POST /telemetry` → validates payload against `TelemetryBatchSchema` (1 MB body limit, 1–500 events/batch) and responds `202 Accepted`

> **Note:** In `stdio` MCP mode, `stdout` is strictly reserved for JSON-RPC messages. All server logs are written exclusively to `stderr`.

---

## Security Notes

- Android `adb` commands use `node:child_process` `execFile` (no shell interpolation) and validate `packageName`, `activityName`, and device `serial` against strict regex allowlists.
- Personal paths in `.agents/mcp_config.json` and `.env` files are excluded via `.gitignore`; only `mcp_config.example.json` is committed.
- Telemetry collector binds to loopback (`127.0.0.1`) only and enforces a 1 MB (`413 Payload Too Large`) request limit.

## Verification

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm --filter @ismkerem/react-native-perf-mcp test
```

---

## License

MIT — see [LICENSE](LICENSE).
