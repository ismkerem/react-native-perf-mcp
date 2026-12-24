import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  openScrollProfiler,
  summarizeScrollProfile,
} from "../dist/trace/scrollProfile.js";

const fixture = fileURLToPath(new URL("./scroll-device.cjs", import.meta.url));
const entry = fileURLToPath(new URL("../dist/stdio.js", import.meta.url));
const input = {
  phase: "after",
  packageName: "com.test.feed",
  baseline: "feed",
  runs: 1,
  swipes: 1,
};

function start(dir, mode, args) {
  return spawn(process.execPath, ["--require", fixture, entry, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      RN_PERF_PORT: String(45000 + Math.floor(Math.random() * 10000)),
      RN_PERF_SCROLL_DIR: dir,
      SCROLL_TEST_MODE: mode,
      SCROLL_TEST_LOG: path.join(dir, "calls.log"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}
async function cli(dir, phase, mode = "normal", extra = []) {
  const child = start(dir, mode, [
    "profile",
    "scroll",
    "--package",
    input.packageName,
    "--baseline",
    "feed",
    "--phase",
    phase,
    "--runs",
    "1",
    "--swipes",
    "1",
    ...extra,
  ]);
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  return { code, result: stdout ? JSON.parse(stdout) : null, stderr };
}

async function viaMcp(dir, mode) {
  const child = start(dir, mode, []);
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const closed = once(child, "close");
  const send = (obj) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "scroll-test", version: "1" },
      },
    });
    assert.ok(JSON.parse((await lines.next()).value).result.serverInfo);
    send({ method: "notifications/initialized" });
    send({
      id: 2,
      method: "tools/call",
      params: { name: "profile_scroll", arguments: input },
    });
    const response = JSON.parse((await lines.next()).value).result;
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  } finally {
    child.stdin.end();
    await closed;
  }
}

test("scroll rejects untimed, unresolved and empty CPU samples", () => {
  const nodes = [{ id: 1, callFrame: { functionName: "work" } }];
  for (const profile of [
    { nodes },
    { nodes, samples: [1], timeDeltas: [] },
    { nodes, samples: [2], timeDeltas: [20] },
    { nodes, samples: [1], timeDeltas: [0] },
  ])
    assert.throws(() => summarizeScrollProfile(profile));
});

test(
  "CLI and MCP share durable paired captures and gate both metrics",
  { timeout: 90000 },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "rn-scroll-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const missing = await cli(dir, "after");
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Cannot read scroll baseline/);
    assert.equal((await cli(dir, "before")).result.status, "BASELINE_SAVED");
    const same = await viaMcp(dir, "normal");
    assert.equal(same.status, "PASS");
    assert.equal(same.jankDeltaPp, 0);
    assert.equal(same.jsDeltaMsPerSwipe, 0);
    assert.equal(same.current.runs[0].js.samples, 24);
    const native = await cli(dir, "after", "native-regression");
    assert.equal(native.code, 1);
    assert.equal(native.result.jankDeltaPp, 19);
    assert.equal(native.result.status, "FAIL");
    assert.equal((await viaMcp(dir, "js-regression")).status, "FAIL");
    const mismatch = await cli(dir, "after", "normal", ["--swipes", "2"]);
    assert.equal(mismatch.code, 2);
    assert.equal(mismatch.result.status, "INSUFFICIENT_DATA");
    for (const mode of ["missing", "wrong-device"]) {
      const partial = await cli(dir, "after", mode);
      assert.equal(partial.code, 2);
      assert.equal(partial.result.current.runs[0].js, null);
      assert.equal(partial.result.current.runs[0].frames, 100);
    }
    assert.equal((await cli(dir, "before", "normal", ["--runs", "3"])).code, 0);
    const repeated = await cli(dir, "after", "outlier", ["--runs", "3"]);
    assert.equal(repeated.result.current.runs[1].jankPercent, 20);
    assert.equal(repeated.result.status, "PASS");
    assert.equal(repeated.result.after.medianJankPercent, 1);
    const broken = await cli(dir, "after", "swipe-error");
    assert.equal(broken.code, 1);
    const calls = await readFile(path.join(dir, "calls.log"), "utf8");
    assert.match(
      calls,
      /shell input swipe[^\n]*\nProfiler.stop\nreverse --remove tcp:43128/,
    );
    const busy = await cli(dir, "before", "busy");
    assert.equal(busy.code, 1);
    const afterBusy = await readFile(path.join(dir, "calls.log"), "utf8");
    assert.doesNotMatch(afterBusy.slice(calls.length), /reverse --remove/);
    assert.equal((await cli(dir, "before", "missing")).code, 2);
    assert.equal((await cli(dir, "after")).result.status, "INSUFFICIENT_DATA");
  },
);

test(
  "the scroll sampler records timed samples over a real CDP websocket",
  { timeout: 15000 },
  async (t) => {
    const target = spawn(
      process.execPath,
      ["--inspect=127.0.0.1:0", "-e", "setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const exited = once(target, "close");
    t.after(async () => {
      target.kill();
      await exited;
    });
    const stderr = createInterface({ input: target.stderr });
    const [addressLine] = await once(stderr, "line");
    const wsUrl = addressLine.match(/ws:\/\/\S+/)?.[0];
    assert.ok(wsUrl, addressLine);

    let confirm;
    const observed = new Promise((resolve) => {
      confirm = resolve;
    });
    const metro = createServer((req, res) => {
      if (req.url === "/json/list") {
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify([
              { appId: input.packageName, webSocketDebuggerUrl: wsUrl },
            ]),
          );
      } else if (req.url === "/probe") {
        confirm();
        res.writeHead(204).end();
      } else res.writeHead(404).end();
    });
    metro.listen(0, "127.0.0.1");
    await once(metro, "listening");
    t.after(() => {
      metro.closeAllConnections();
      metro.close();
    });
    const port = metro.address().port;
    const cdp = await openScrollProfiler(
      input.packageName,
      port,
      async (send) => {
        await Promise.all([
          send("http://127.0.0.1:" + port + "/probe"),
          observed,
        ]);
      },
    );
    t.after(() => cdp.close());
    await cdp.command("Profiler.start");
    await cdp.command("Runtime.evaluate", {
      expression:
        "(function scrollWork() { const end = performance.now() + 160; while (performance.now() < end) {} })()",
    });
    const { profile } = await cdp.command("Profiler.stop");
    const summary = summarizeScrollProfile(profile);
    assert.ok(summary.samples >= 10 && summary.functionSampleMs > 0);
  },
);

test("Hermes square-bracket root samples do not count as function work", () => {
  const summary = summarizeScrollProfile({
    nodes: [{id:1,callFrame:{functionName:"[root]"}},{id:2,callFrame:{functionName:"render"}}],
    samples: [1,2], timeDeltas: [9000,1000],
  });
  assert.equal(summary.sampledMs,10);
  assert.equal(summary.functionSampleMs,1);
  assert.deepEqual(summary.topFunctions.map(f => f.functionName), ["render"]);
});
