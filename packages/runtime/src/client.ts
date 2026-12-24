import {
  DEFAULT_COLLECTOR_PORT,
  type TelemetryBatch,
  type TelemetryEvent,
} from "@react-native-perf-mcp/shared";

export interface TelemetryClientOptions {
  endpoint?: string;
  appName?: string;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  enabled?: boolean;
}

export function isDevMode(): boolean {
  const globalObj = globalThis as typeof globalThis & { __DEV__?: boolean };
  return globalObj.__DEV__ === true;
}

function createSessionId(): string {
  return `rn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export class TelemetryClient {
  private readonly endpoint: string;
  private readonly appName?: string;
  private readonly sessionId: string;
  private readonly maxBatchSize: number;
  private readonly flushIntervalMs: number;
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
    this.maxBatchSize = options.maxBatchSize ?? 50;
    this.flushIntervalMs = options.flushIntervalMs ?? 2000;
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

  getActiveInteraction(): string | undefined {
    return this.activeInteraction;
  }

  setActiveInteraction(name?: string): void {
    this.activeInteraction = name;
  }

  record(event: TelemetryEvent): void {
    if (!this.enabled) return;

    const taggedEvent: TelemetryEvent =
      event.interactionName || !this.activeInteraction
        ? event
        : { ...event, interactionName: this.activeInteraction };

    this.queue.push(taggedEvent);

    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<boolean> {
    if (!this.enabled || this.flushing || this.queue.length === 0) {
      return false;
    }

    this.flushing = true;
    const eventsToSend = this.queue.splice(0, 500);
    const batch: TelemetryBatch = {
      sessionId: this.sessionId,
      ...(this.appName ? { appName: this.appName } : {}),
      events: eventsToSend,
    };

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
      });
      return response.ok;
    } catch {
      return false;
    } finally {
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
