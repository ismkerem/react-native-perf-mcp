---
name: rn-performance
description: Evidence-driven React Native performance workflow using react-native-perf-mcp. Enforces Measure -> Diagnose -> Fix -> Verify (PASS/FAIL), checks React Compiler status, and bans speculative memoization.
---

# React Native Performance Workflow (Anti-Slop)

Follow a strict closed loop whenever investigating or optimizing React Native performance.

## Core Rules

1. **Never optimize blindly.** Do not add `useMemo`, `useCallback`, or `React.memo` without runtime evidence proving the component is slow or re-rendering excessively.
2. **Respect React Compiler.** Check `reactCompiler.enabled` returned by `scan_static_antipatterns`. When React Compiler is enabled, do not insert redundant manual `useMemo`/`useCallback` unless runtime telemetry still proves a bottleneck.
3. **Separate `__DEV__` signals from Release truth.** JavaScript `__DEV__` timings are significantly slower than Release builds. Treat `__DEV__` render telemetry as a diagnostic lead and confirm real frame jank/startup impact via `android_get_perf_snapshot` and `android_measure_cold_start` when a device is attached.
4. **Static findings are leads, not proof.** Output from `scan_static_antipatterns` highlights candidates to inspect; confirm impact with runtime telemetry before refactoring.
5. **Measure before changing code.** Always capture a baseline snapshot (`before`) scoped to the affected `interactionName` when available.
6. **Verify every change with a budget gate.** After applying a fix, capture an `after` snapshot and run `compare_perf_snapshots`. Only keep changes that achieve `status: "PASS"` or demonstrate a clear, justified improvement.

## Standard Workflow

1. **Setup (Android Live Telemetry Only)**
   - Run `android_list_devices` and `android_setup_reverse` so the emulator/USB device can reach `127.0.0.1:43127`.
2. **Scan & PR Triage**
   - For changed files in a branch/PR, prefer `scan_git_diff(compact: true)` to minimize token usage.
   - For a full directory/screen audit, call `scan_static_antipatterns(compact: true)` and note `reactCompiler.enabled`.
   - Optionally run `scan_secrets_exposure` and `analyze_bundle_size` when auditing release readiness.
3. **Baseline Measurement**
   - Clear stale events with `clear_perf_telemetry(interactionName?)`.
   - For Android scrolling, call `profile_scroll` with a named baseline and phase `before`. After the edit, restore the same screen and starting position and call it with phase `after`. Report both median deltas and any missing evidence.
   - For other JS interactions, reproduce the target flow with the render profiler and stall monitor enabled.
   - For deep JS hotspots, capture a live Hermes profile with `capture_hermes_cpu_profile` or distill an existing file with `distill_cpu_profile`.
   - For Android jank vs JS diagnosis, call `correlate_js_and_android`. For suspected memory leaks across screen open/close loops, run `android_leak_cycle` or `check_memory_leak`.
   - Inspect top offenders via `get_perf_hotspots`.
   - Save the baseline with `take_perf_snapshot(name: "before", resetAfter: true, interactionName)`.
4. **Targeted Fix**
   - Use `topChangedProps`, `brokenMemoCount`, `nestedUpdateCount`, `avgUpdateDurationMs`, and `maxStallMs` to fix the root cause:
     - High `renderCount` + unstable `topChangedProps`: stabilize inline objects/callbacks (if not compiler-handled) or extract child components.
     - `brokenMemoCount > 0`: remove ineffective `React.memo` or fix context/state reads causing updates with unchanged props.
     - `nestedUpdateCount > 0`: remove synchronous `setState` cascades inside `useEffect`.
     - High `maxStallMs`: offload or reduce synchronous JS work on the main thread.
     - Unscoped store hooks or inline context `value`: narrow selectors or split fast-changing state.
5. **Verification**
   - Reproduce the exact same flow.
   - Save the result with `take_perf_snapshot(name: "after", resetAfter: false, interactionName)`.
   - Run `compare_perf_snapshots(beforeName: "before", afterName: "after", budget?)` (or `compare_perf_snapshot_groups` for multi-run median comparison when emulator timing is noisy).
   - Report `budgetResult.status` (`PASS` / `FAIL` / `INSUFFICIENT_DATA`), deltas, warnings, and remaining `recommendations`.
