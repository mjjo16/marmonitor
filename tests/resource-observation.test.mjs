import assert from "node:assert/strict";
import childProcess from "node:child_process";
import Module, { createRequire, syncBuiltinESMExports } from "node:module";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { getDefaults } from "../dist/config/index.js";

const require = createRequire(import.meta.url);
const usagePath = require.resolve("pidusage");
const originalUsageModule = require.cache[usagePath];
let pids = [900001];
let usage = {};
let batchFailure = false;
let measuredPids = [];
const usageModule = new Module(usagePath);
usageModule.filename = usagePath;
usageModule.loaded = true;
usageModule.exports = async (requestedPids) => {
  measuredPids = requestedPids;
  if (batchFailure) throw new Error("fixture measurement failure");
  return usage;
};
require.cache[usagePath] = usageModule;

// Supply a fixed process census without executing ps or reading real session files.
const originalExecFile = childProcess.execFile;
const stub = () => {
  throw new Error("Unexpected callback-style execFile");
};
stub[promisify.custom] = (command, args) => {
  const result = Promise.resolve().then(() => {
    assert.equal(command, "ps");
    const column = args[1];
    let rows;
    if (column === "pid,ppid,uid,%cpu,%mem,comm") {
      rows = pids.map((pid) => `${pid} 1 501 0.0 0.0 /fixture/claude`);
    } else {
      const values = {
        "pid,comm": "/fixture/claude",
        "pid,args": "/fixture/claude",
        "pid,ppid": "1",
        "pid,uid": "501",
        "pid,%cpu": "0.0",
        "pid,%mem": "0.0",
      };
      assert.ok(column in values, `Unexpected process query ${args.join(" ")}`);
      rows = pids.map((pid) => `${pid} ${values[column]}`);
    }
    return { stdout: `HEADER\n${rows.join("\n")}\n`, stderr: "" };
  });
  result.child = { pid: 990000 };
  return result;
};
childProcess.execFile = stub;
syncBuiltinESMExports();
let scanAgents;
try {
  ({ scanAgents } = await import("../dist/scanner/index.js"));
} finally {
  childProcess.execFile = originalExecFile;
  syncBuiltinESMExports();
  if (originalUsageModule) require.cache[usagePath] = originalUsageModule;
  else Reflect.deleteProperty(require.cache, usagePath);
}
const { sessionEnrichmentCache } = await import("../dist/scanner/cache.js");
const { buildAttentionItems } = await import("../dist/output/utils.js");
const { renderJumpAttentionChooser } = await import("../dist/output/index.js");
const { groupByParent } = await import("../dist/scanner/group.js");
const config = getDefaults();
config.display.showDead = false;
const scan = () => scanAgents(config, { enrichmentMode: "light" });
const measured = { cpu: 0, memory: 50 * 1024 * 1024 };

afterEach(() => {
  pids = [900001];
  usage = {};
  batchFailure = false;
  measuredPids = [];
  sessionEnrichmentCache.clear();
});

describe("process census survives resource measurement failure", () => {
  it("keeps a detected CLI when the entire resource query fails", async () => {
    batchFailure = true;
    const agents = await scan();
    assert.deepEqual(measuredPids, pids);
    assert.deepEqual(
      agents.map((agent) => agent.pid),
      pids,
    );
    assert.equal(agents[0].resourceUsageAvailable, false);
    assert.equal(agents[0].status, "Unmatched");
    assert.equal(agents[0].sessionMatched, false);
  });

  it("keeps the missing PID in a partially successful batch", async () => {
    pids = [900001, 900002];
    usage = { 900001: measured };
    const agents = await scan();
    assert.equal(agents.length, 2);
    assert.equal(agents.find((agent) => agent.pid === 900001).resourceUsageAvailable, true);
    assert.equal(agents.find((agent) => agent.pid === 900002).resourceUsageAvailable, false);
  });

  it("still filters a measured tiny process", async () => {
    usage = { 900001: { cpu: 0, memory: 1024 * 1024 } };
    assert.deepEqual(await scan(), []);
  });

  it("treats invalid samples as unavailable and recovers on a later successful query", async () => {
    for (const invalid of [
      { cpu: Number.NaN, memory: 0 },
      { cpu: 0, memory: Number.POSITIVE_INFINITY },
      { cpu: -1, memory: measured.memory },
    ]) {
      usage = { 900001: invalid };
      const [agent] = await scan();
      assert.equal(agent.resourceUsageAvailable, false);
      assert.ok(Number.isFinite(agent.cpuPercent));
      assert.ok(Number.isFinite(agent.memoryMb));
    }
    usage = { 900001: measured };
    const [agent] = await scan();
    assert.equal(agent.resourceUsageAvailable, true);
    assert.equal(agent.memoryMb, 50);
  });

  it("does not infer a stall from an unavailable CPU sample or display it as measured zero", async () => {
    sessionEnrichmentCache.set("Claude Code:900001", {
      cwd: "/fixture",
      sessionMatched: true,
      status: "Idle",
      sessionId: "fixture-session",
      observedActivityAt: 1,
      lastActivityAt: 1,
    });
    const agents = await scan();
    assert.equal(agents.length, 1);
    assert.notEqual(agents[0].status, "Stalled");
    assert.equal(buildAttentionItems(agents)[0].resourceUsageAvailable, false);
    assert.match(renderJumpAttentionChooser(agents), /CPU:\? MEM:\?/);
    usage = { 900001: measured };
    assert.equal((await scan())[0].status, "Stalled");
  });

  it("propagates incomplete resource totals from an active worker", async () => {
    const parent = {
      agentName: "Claude Code",
      pid: 1,
      cwd: "/fixture",
      status: "Idle",
      cpuPercent: 2,
      memoryMb: 10,
      resourceUsageAvailable: true,
    };
    const child = {
      ...parent,
      pid: 2,
      ppid: 1,
      status: "Active",
      phase: "tool",
      cpuPercent: 0,
      memoryMb: 0,
      resourceUsageAvailable: false,
    };
    const [grouped] = groupByParent([parent, child]);
    assert.equal(grouped.resourceUsageAvailable, false);
    assert.equal(grouped.workers[0].resourceUsageAvailable, false);
  });
});
