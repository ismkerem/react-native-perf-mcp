import {
  Profiler,
  createElement,
  useRef,
  type ProfilerOnRenderCallback,
  type ReactNode,
} from "react";
import { getPerfClient, type TelemetryClient } from "./client.js";

export function getChangedPropNames(
  prevProps: Record<string, unknown>,
  nextProps: Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(prevProps), ...Object.keys(nextProps)]);
  const changed: string[] = [];

  for (const key of keys) {
    if (!Object.is(prevProps[key], nextProps[key])) {
      changed.push(key);
    }
  }

  return changed;
}

export function usePropDiffTracker(
  props: Record<string, unknown>,
  client?: TelemetryClient,
): string[] {
  const activeClient = client ?? getPerfClient();
  const prevPropsRef = useRef<Record<string, unknown> | null>(null);

  if (!activeClient || !activeClient.isEnabled) {
    return [];
  }

  const changed = prevPropsRef.current
    ? getChangedPropNames(prevPropsRef.current, props)
    : [];

  prevPropsRef.current = props;
  return changed;
}

export interface PerfProfilerProps {
  id: string;
  children: ReactNode;
  client?: TelemetryClient;
}

export function PerfProfiler({ id, children, client }: PerfProfilerProps) {
  const onRender: ProfilerOnRenderCallback = (
    profilerId,
    phase,
    actualDuration,
    baseDuration,
  ) => {
    const activeClient = client ?? getPerfClient();
    if (!activeClient || !activeClient.isEnabled) return;

    activeClient.record({
      type: "render",
      timestamp: Date.now(),
      componentName: profilerId,
      phase,
      actualDurationMs: Math.round(actualDuration * 100) / 100,
      baseDurationMs: Math.round(baseDuration * 100) / 100,
    });
  };

  return createElement(Profiler, { id, onRender }, children);
}
