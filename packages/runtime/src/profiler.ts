import {
  Profiler,
  createElement,
  useEffect,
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
  const enabled = Boolean(activeClient && activeClient.isEnabled);

  const changed =
    enabled && prevPropsRef.current
      ? getChangedPropNames(prevPropsRef.current, props)
      : [];

  useEffect(() => {
    if (enabled) {
      prevPropsRef.current = props;
    }
  });

  return changed;
}

export interface PerfProfilerProps {
  id: string;
  children: ReactNode;
  changedProps?: string[];
  memoized?: boolean;
  client?: TelemetryClient;
}

function safeRoundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

export function PerfProfiler({
  id,
  children,
  changedProps,
  memoized,
  client,
}: PerfProfilerProps) {
  const changedPropsRef = useRef<string[] | undefined>(changedProps);
  changedPropsRef.current = changedProps;
  const memoizedRef = useRef<boolean | undefined>(memoized);
  memoizedRef.current = memoized;

  const onRender: ProfilerOnRenderCallback = (
    profilerId,
    phase,
    actualDuration,
    baseDuration,
  ) => {
    const activeClient = client ?? getPerfClient();
    if (!activeClient || !activeClient.isEnabled) return;

    const latestChangedProps = changedPropsRef.current;
    activeClient.record({
      type: "render",
      timestamp: Date.now(),
      componentName: profilerId,
      phase,
      actualDurationMs: safeRoundMs(actualDuration),
      baseDurationMs: safeRoundMs(baseDuration),
      ...(memoizedRef.current !== undefined
        ? { memoized: memoizedRef.current }
        : {}),
      ...(latestChangedProps && latestChangedProps.length > 0
        ? { changedProps: latestChangedProps }
        : {}),
    });
  };

  return createElement(Profiler, { id, onRender }, children);
}
