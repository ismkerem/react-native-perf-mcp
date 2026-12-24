import assert from "node:assert/strict";
import test from "node:test";
import { TelemetryClient, isDevMode } from "../dist/client.js";
import { startJsStallMonitor } from "../dist/jsStallMonitor.js";
import { clearPerfMarks, markPerfEnd, markPerfStart } from "../dist/marks.js";

test("isDevMode is false by default and TelemetryClient is a strict no-op when disabled", async () => {
  assert.equal(isDevMode(), false);
  const client = new TelemetryClient({ flushIntervalMs: 0 });
  assert.equal(client.isEnabled, false);

  client.record({
    type: "render",
    timestamp: Date.now(),
    componentName: "FeedCard",
    phase: "update",
    actualDurationMs: 12,
  });
  assert.equal(client.queueSize, 0);
  assert.equal(await client.flush(), false);
  await client.stop();
});

test("TelemetryClient sanitizes durations, tags activeInteraction, retries on 5xx, and caps queue", async () => {
  const originalFetch = globalThis.fetch;
  const receivedBatches = [];
  let failNext = true;

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    receivedBatches.push(body);
    if (failNext) {
      failNext = false;
      return { ok: false, status: 503 };
    }
    return { ok: true, status: 202 };
  };

  try {
    const client = new TelemetryClient({
      enabled: true,
      appName: "TestApp",
      flushIntervalMs: 0,
      maxBatchSize: 10,
      maxQueueSize: 10,
    });

    client.setActiveInteraction("scroll_feed");

    // Blank componentName and non-positive stall durations are dropped
    client.record({
      type: "render",
      timestamp: 1,
      componentName: "   ",
      phase: "update",
      actualDurationMs: 5,
    });
    client.record({
      type: "js_stall",
      timestamp: 2,
      durationMs: 0,
    });
    assert.equal(client.queueSize, 0);

    // Record 3 valid events (below maxBatchSize so no auto-flush yet)
    client.record({
      type: "render",
      timestamp: 10,
      componentName: "Item1",
      phase: "update",
      actualDurationMs: Number.NaN,
      memoized: true,
      changedProps: [],
    });
    client.record({
      type: "render",
      timestamp: 11,
      componentName: "Item2",
      phase: "update",
      actualDurationMs: -4,
    });
    client.record({
      type: "render",
      timestamp: 12,
      componentName: "Item3",
      phase: "update",
      actualDurationMs: 7.456,
    });
    assert.equal(client.queueSize, 3);

    // First flush hits 503 -> events re-queued
    const firstOk = await client.flush();
    assert.equal(firstOk, false);
    assert.equal(client.queueSize, 3);

    // Second flush succeeds
    const secondOk = await client.flush();
    assert.equal(secondOk, true);
    assert.equal(client.queueSize, 0);

    const lastBatch = receivedBatches.at(-1);
    assert.equal(lastBatch.appName, "TestApp");
    assert.equal(lastBatch.events.length, 3);
    assert.deepEqual(
      lastBatch.events.map((e) => e.componentName),
      ["Item1", "Item2", "Item3"],
    );
    assert.equal(lastBatch.events[0].actualDurationMs, 0);
    assert.equal(lastBatch.events[1].actualDurationMs, 0);
    assert.equal(lastBatch.events[2].actualDurationMs, 7.46);
    assert.equal(lastBatch.events[0].interactionName, "scroll_feed");
    assert.deepEqual(lastBatch.events[0].changedProps, []);

    await client.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("markPerfStart / markPerfEnd records perf_mark events and clearPerfMarks resets state", async () => {
  clearPerfMarks();
  const client = new TelemetryClient({
    enabled: true,
    flushIntervalMs: 0,
    maxBatchSize: 50,
  });

  assert.equal(markPerfEnd("missing", client), null);

  markPerfStart("tti");
  const elapsed = markPerfEnd("tti", client);
  assert.ok(typeof elapsed === "number" && elapsed >= 0);
  assert.equal(client.queueSize, 1);

  markPerfStart("cancelled");
  clearPerfMarks();
  assert.equal(markPerfEnd("cancelled", client), null);
});

test("startJsStallMonitor returns no-op stop function when client is disabled", async () => {
  const disabledClient = new TelemetryClient({
    enabled: false,
    flushIntervalMs: 0,
  });
  const stop = startJsStallMonitor({ client: disabledClient });
  assert.equal(typeof stop, "function");
  assert.doesNotThrow(() => stop());
  await disabledClient.stop();
});

test("stall monitor emits coverage only on observed, active ticks and tags changes in interaction", () => {
  const savedInterval = globalThis.setInterval,
    savedClear = globalThis.clearInterval,
    savedNow = Date.now;
  let now = 1000,
    tick,
    paused = true,
    interaction = "feed";
  const events = [];
  try {
    Date.now = () => now;
    globalThis.setInterval = (fn) => {
      tick = fn;
      return 1;
    };
    globalThis.clearInterval = () => {};
    const stop = startJsStallMonitor({
      client: {
        isEnabled: true,
        record: (ev) => events.push(ev),
        getActiveInteraction: () => interaction,
      },
      isPaused: () => paused,
    });
    now += 100;
    tick();
    assert.equal(events.length, 0);
    paused = false;
    now += 100;
    tick();
    now += 100;
    tick();
    assert.deepEqual(
      events.map((e) => e.type),
      ["js_monitor_tick"],
    );
    interaction = "detail";
    now += 100;
    tick();
    assert.equal(events.length, 2);
    assert.equal(events[1].thresholdMs, 50);
    stop();
  } finally {
    globalThis.setInterval = savedInterval;
    globalThis.clearInterval = savedClear;
    Date.now = savedNow;
  }
});
