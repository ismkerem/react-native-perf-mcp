import {
  DEFAULT_COLLECTOR_PORT,
  type TelemetryBatch,
  type TelemetryEvent,
} from "./types.js";

const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_MAX_QUEUE_SIZE = 1000;
const DEFAULT_FLUSH_INTERVAL_MS = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3000;
const SERVER_MAX_BATCH_EVENTS = 500;

export interface TelemetryClientOptions {
  endpoint?: string;
  appName?: string;
  maxBatchSize?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  requestTimeoutMs?: number;
  enabled?: boolean;
}

export function isDevMode(): boolean {
  const globalObj = globalThis as typeof globalThis & { __DEV__?: boolean };
  return globalObj.__DEV__ === true;
}

function createSessionId(): string {
  return `rn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeNonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

function sanitizeEvent(event: TelemetryEvent): TelemetryEvent | null {
  const timestamp = Number.isFinite(event.timestamp)
    ? event.timestamp
    : Date.now();

  if (event.type === "render") {
    const componentName = event.componentName.trim();
    if (!componentName) return null;
    return {
      ...event,
      timestamp,
      componentName,
      actualDurationMs: sanitizeNonNegative(event.actualDurationMs),
      ...(event.baseDurationMs !== undefined
        ? { baseDurationMs: sanitizeNonNegative(event.baseDurationMs) }
        : {}),
    };
  }

  if (event.type === "js_monitor_tick") {
    return Number.isFinite(event.thresholdMs) && event.thresholdMs > 0 ? {...event, timestamp} : null;
  }

  if (event.type === "perf_mark") {
    const name = event.name.trim();
    if (!name) return null;
    return {
      ...event,
      timestamp,
      name,
      durationMs: sanitizeNonNegative(event.durationMs),
    };
  }

  if (!Number.isFinite(event.durationMs) || event.durationMs <= 0) {
    return null;
  }
  return {
    ...event,
    timestamp,
    durationMs: Math.round(event.durationMs * 100) / 100,
  };
}

export class TelemetryClient {
  private readonly endpoint: string;
  private readonly appName?: string;
  private readonly sessionId: string;
  private readonly maxBatchSize: number;
  private readonly maxQueueSize: number;
  private readonly flushIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly enabled: boolean;

  private queue: TelemetryEvent[] = [];
  private activeInteraction?: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;

  constructor(options: TelemetryClientOptions = {}) {
    this.endpoint =
      options.endpoint ?? `http://127.0.0.1:${DEFAULT_COLLECTOR_PORT}/telemetry`;
    this.appName = options.appName;
    this.sessionId = createSessionId();
    this.maxQueueSize = Math.max(
      1,
      options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE,
    );
    this.maxBatchSize = Math.max(
      1,
      Math.min(
        SERVER_MAX_BATCH_EVENTS,
        this.maxQueueSize,
        options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
      ),
    );
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.enabled = options.enabled ?? isDevMode();

    if (this.enabled && this.flushIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, this.flushIntervalMs);
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get queueSize(): number {
    return this.queue.length;
  }

  getActiveInteraction(): string | undefined {
    return this.activeInteraction;
  }

  setActiveInteraction(name?: string): void {
    this.activeInteraction = name;
  }

  private enforceQueueCap(): void {
    if (this.queue.length > this.maxQueueSize) {
      this.queue = this.queue.slice(-this.maxQueueSize);
    }
  }

  record(event: TelemetryEvent): void {
    if (!this.enabled) return;

    const clean = sanitizeEvent(event);
    if (!clean) return;

    const taggedEvent: TelemetryEvent =
      clean.interactionName || !this.activeInteraction
        ? clean
        : { ...clean, interactionName: this.activeInteraction };

    this.queue.push(taggedEvent);
    this.enforceQueueCap();

    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<boolean> {
    if (!this.enabled || this.flushing || this.queue.length === 0) {
      return false;
    }

    this.flushing = true;
    const eventsToSend = this.queue.splice(0, SERVER_MAX_BATCH_EVENTS);
    const batch: TelemetryBatch = {
      sessionId: this.sessionId,
      ...(this.appName ? { appName: this.appName } : {}),
      events: eventsToSend,
    };

    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), this.requestTimeoutMs)
      : null;

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          this.queue = [...eventsToSend, ...this.queue];
          this.enforceQueueCap();
        }
        return false;
      }
      return true;
    } catch {
      this.queue = [...eventsToSend, ...this.queue];
      this.enforceQueueCap();
      return false;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
      this.flushing = false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}

let defaultClient: TelemetryClient | null = null;

export function initPerfCollector(
  options: TelemetryClientOptions = {},
): TelemetryClient {
  if (defaultClient) {
    void defaultClient.stop();
  }
  defaultClient = new TelemetryClient(options);
  return defaultClient;
}

export function getPerfClient(): TelemetryClient | null {
  return defaultClient;
}

export function setActiveInteraction(name?: string): void {
  defaultClient?.setActiveInteraction(name);
}

export function recordTelemetryEvent(event: TelemetryEvent): void {
  defaultClient?.record(event);
}
