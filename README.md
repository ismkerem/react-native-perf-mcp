# react-native-perf-mcp

An evidence-driven React Native performance platform built for AI coding agents. Provides a closed **Measure → Diagnose → Fix → Verify (`PASS`/`FAIL`)** loop with minimal token usage.

## Packages

- **`packages/shared`** — Shared Zod schemas and TypeScript types (`TelemetryEvent`, `TelemetryBatch`, `PerfBudget`, `DEFAULT_COLLECTOR_PORT = 43127`).
- **`packages/mcp-server`** — Stdio MCP server + local HTTP telemetry collector (`127.0.0.1:43127`), TypeScript AST static analyzer, Android `adb` metrics runner, and Hermes `.cpuprofile` trace distiller.
- **`packages/runtime`** — Zero-native, `__DEV__`-only runtime collector (`TelemetryClient`, `PerfProfiler`, `startJsStallMonitor`, `usePropDiffTracker`).
- **`skills/rn-performance/SKILL.md`** — Anti-slop agent skill that bans speculative memoization and enforces baseline/post-fix verification.

## Quick Start

```bash
pnpm install
pnpm -r build
```

Copy `mcp_config.example.json` to your agent's MCP config (e.g. `.agents/mcp_config.json`) and replace the placeholder path with your local build path.

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `ping_rn_perf` | Verify MCP server connectivity |
| `scan_static_antipatterns` | AST scan for React Native performance leads (supports `compact: true`) |
| `get_perf_hotspots` | Top expensive runtime components and JS thread stalls (filterable by `interactionName`) |
| `take_perf_snapshot` | Save a named baseline/post-fix summary snapshot |
| `compare_perf_snapshots` | Compute before/after deltas and evaluate a `PASS`/`FAIL` performance budget |
| `clear_perf_telemetry` | Clear live telemetry buffer while keeping saved snapshots |
| `android_get_perf_snapshot` | Zero-code `adb dumpsys gfxinfo` + `meminfo` snapshot |
| `android_measure_cold_start` | Cold start timing via `adb shell am start -W` |
| `distill_cpu_profile` | Distill a `.cpuprofile` JSON file into top self-time hot functions |

## Runtime Collector (`__DEV__` only)

```ts
import { initPerfCollector, startJsStallMonitor, setActiveInteraction } from "@react-native-perf-mcp/runtime";

initPerfCollector({ appName: "MyApp" });
const stopStallMonitor = startJsStallMonitor({ screenName: "Feed" });

setActiveInteraction("scroll_feed");
```

The collector is a strict no-op when `__DEV__` is not `true`, and silently drops network errors when the MCP server is offline.

## License

MIT
