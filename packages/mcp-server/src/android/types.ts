export interface AndroidDevice {
  serial: string;
  state: string;
}

export interface GfxInfoMetrics {
  processFound: boolean;
  totalFrames: number;
  jankyFrames: number;
  jankPercent: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  missedVsync: number;
  slowUiThread: number;
}

export interface MemInfoMetrics {
  totalPssMb: number | null;
  javaHeapMb: number | null;
  nativeHeapMb: number | null;
  graphicsMb: number | null;
}

export interface ColdStartMetrics {
  component: string;
  totalTimeMs: number | null;
  waitTimeMs: number | null;
  launchState: string | null;
}

export interface CpuSampleMetrics {
  pid: number | null;
  cpuPercent: number | null;
}

export interface ScreenSize {
  width: number;
  height: number;
}
