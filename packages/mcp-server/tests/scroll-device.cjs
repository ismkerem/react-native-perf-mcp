// Simulation of the external ADB and Metro/Hermes boundaries for CLI and stdio tests.
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const { promisify } = require("node:util");
const { appendFileSync } = require("node:fs");

const pkg = "com.test.feed";
const mode = process.env.SCROLL_TEST_MODE;
const realFetch = globalThis.fetch;
let hostPort;
let recording = false;
let runNumber = 0;
const log = (value) =>
  appendFileSync(process.env.SCROLL_TEST_LOG, value + "\n");

const original = childProcess.execFile;
function execFile(...args) {
  return original(...args);
}
execFile[promisify.custom] = async (cmd, flags, ...rest) => {
  if (cmd !== "adb") return promisify(original)(cmd, flags, ...rest);
  const args = flags[0] === "-s" ? flags.slice(2) : flags;
  const line = args.join(" ");
  log(line);
  let stdout = "";
  if (line === "devices")
    stdout = "List of devices attached\ntest-device device\n";
  else if (line.startsWith("reverse --no-rebind ")) {
    if (mode === "busy") throw new Error("cannot rebind");
    hostPort = args[3].split(":")[1];
  } else if (line.startsWith("reverse --remove ")) hostPort = undefined;
  else if (line === "shell dumpsys activity activities")
    stdout = "topResumedActivity=ActivityRecord{abcd u0 " + pkg + "/.Main t11}";
  else if (line === "shell dumpsys package " + pkg)
    stdout = "  pkgFlags=[ DEBUGGABLE ]";
  else if (line === "shell pidof " + pkg) stdout = "121";
  else if (line === "shell wm size") stdout = "Physical size: 1080x2400";
  else if (line.startsWith("shell dumpsys meminfo"))
    stdout = "TOTAL PSS: 102400";
  else if (line.endsWith(" reset")) runNumber++;
  else if (line.startsWith("shell input swipe")) {
    if (mode === "swipe-error") throw new Error("injected swipe error");
    if (!["missing", "wrong-device"].includes(mode) && !recording)
      throw new Error("Swipe outside CPU recording");
  } else if (line.startsWith("shell dumpsys gfxinfo")) {
    const jank =
      mode === "native-regression" || (mode === "outlier" && runNumber === 2)
        ? 20
        : 1;
    stdout =
      "Total frames rendered: 100\nJanky frames: " +
      jank +
      " (" +
      jank +
      "%)\n95th percentile: 15ms";
  } else throw new Error("Unexpected adb invocation: " + line);
  return { stdout, stderr: "" };
};
childProcess.execFile = execFile;
syncBuiltinESMExports();

globalThis.fetch = async (url, options) => {
  if (String(url).endsWith("/json/list"))
    return Response.json(
      mode === "missing"
        ? []
        : [
            {
              appId: pkg,
              description: "Reanimated UI runtime [C++ connection]",
              webSocketDebuggerUrl: "ws://127.0.0.1/ui",
            },
            {
              appId: pkg,
              description: "React Native Bridgeless [C++ connection]",
              webSocketDebuggerUrl: "ws://127.0.0.1/fixture",
            },
          ],
    );
  return realFetch(url, options);
};
globalThis.WebSocket = class extends EventTarget {
  constructor(url) {
    super();
    if (url.endsWith("/ui")) throw new Error("Selected the worklet instead of the app runtime");
    setImmediate(() => this.dispatchEvent(new Event("open")));
  }
  async send(data) {
    const { id, method, params } = JSON.parse(data);
    log(method);
    if (method === "Profiler.enable") {
      this.dispatchEvent(new MessageEvent("message", {data: JSON.stringify({id, error: {message: "Unsupported method 'Profiler.enable'"}})}));
      return;
    }
    let result = {};
    if (method === "Runtime.evaluate" && mode !== "wrong-device") {
      const url = new URL(
        JSON.parse(params.expression.match(/fetch\(("[^"]+")\)/)[1]),
      );
      url.port = hostPort;
      await realFetch(url);
    }
    if (method === "Profiler.start") recording = true;
    if (method === "Profiler.stop") {
      recording = false;
      const sampleMs =
        mode === "js-regression" || (mode === "outlier" && runNumber === 2)
          ? 4
          : 1;
      result = {
        profile: {
          nodes: [{ id: 1, callFrame: { functionName: "drawFeed" } }],
          samples: Array(24).fill(1),
          timeDeltas: Array(24).fill(sampleMs * 1000),
        },
      };
    }
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ id, result }) }),
    );
  }
  close() {
    this.dispatchEvent(new Event("close"));
  }
};
