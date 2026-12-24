---
name: rn-performance
description: Evidence-driven React Native performance workflow using react-native-perf-mcp. Enforces Measure -> Diagnose -> Fix -> Verify (PASS/FAIL) and bans speculative memoization.
---

# React Native Performance Workflow (Anti-Slop)

Follow a strict closed loop whenever investigating or optimizing React Native performance.

## Core Rules

1. **Never optimize blindly.** Do not add `useMemo`, `useCallback`, or `React.memo` without runtime evidence proving the component is slow or re-rendering excessively.
2. **Static findings are leads, not proof.** Output from `scan_static_antipatterns` highlights candidates to inspect; confirm impact with runtime telemetry before refactoring.
3. **Measure before changing code.** Always capture a baseline snapshot (`before`) scoped to the affected `interactionName` when available.
4. **Fix the smallest root cause.** Prefer stabilizing prop identities, scoping state selectors, fixing `FlatList` patterns, or removing `nested-update` `useEffect` chains over wrapping everything in memoization.
5. **Verify every change with a budget gate.** After applying a fix, capture an `after` snapshot and run `compare_perf_snapshots`. Only keep changes that achieve `status: "PASS"` or demonstrate a clear, justified improvement.

## Standard Workflow

1. **Scan (Optional Triage)**
   - Call `scan_static_antipatterns` on the relevant file or directory to surface likely culprits.
2. **Baseline Measurement**
   - Clear stale events with `clear_perf_telemetry`.
   - Reproduce the target flow (tagged with `interactionName`).
   - Inspect top offenders via `get_perf_hotspots`.
   - Save the baseline with `take_perf_snapshot(name: "before", resetAfter: true, interactionName)`.
3. **Targeted Fix**
   - Use `topChangedProps`, `nestedUpdateCount`, `avgDurationMs`, and `maxStallMs` to fix the root cause:
     - High `renderCount` + unstable `topChangedProps`: stabilize inline objects/callbacks or extract child components.
     - `nestedUpdateCount > 0`: remove synchronous `setState` cascades inside `useEffect`.
     - High `maxStallMs`: offload or reduce synchronous JS work on the main thread.
     - Unscoped store hooks or inline context `value`: narrow selectors or memoize the context value once at the provider.
4. **Verification**
   - Reproduce the exact same flow.
   - Save the result with `take_perf_snapshot(name: "after", resetAfter: false, interactionName)`.
   - Run `compare_perf_snapshots(beforeName: "before", afterName: "after", budget?)`.
   - Report the `budgetResult.status` (`PASS` / `FAIL`), deltas, and remaining `recommendations`.
