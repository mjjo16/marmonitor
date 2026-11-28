import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";

// Capture a process-local command stub when the resolver module is loaded.
// These tests never query or operate the user's real tmux server.
let tree = "100 1\n";
let terminals = "";
let failTree = false;
let failTerminals = false;
let commands = [];
const originalExecFile = childProcess.execFile;
const stub = () => {
  throw new Error("Unexpected callback-style execFile");
};
stub[promisify.custom] = async (command, args) => {
  commands.push([command, ...args]);
  if (command === "tmux" && args[0] === "list-panes") {
    return { stdout: "mjjo:1.1\t100\t/repo\t%1\n", stderr: "" };
  }
  if (command === "ps") {
    if (failTree) throw new Error("fixture process query failed");
    return { stdout: tree, stderr: "" };
  }
  if (command === "lsof") {
    if (failTerminals) throw new Error("fixture terminal query failed");
    return { stdout: terminals, stderr: "" };
  }
  if (command === "tmux" && args[0] === "capture-pane") {
    return { stdout: "owned pane content", stderr: "" };
  }
  throw new Error(`Unexpected fixture command: ${command} ${args.join(" ")}`);
};
childProcess.execFile = stub;
syncBuiltinESMExports();
let resolver;
try {
  resolver = await import("../dist/tmux/index.js");
} finally {
  childProcess.execFile = originalExecFile;
  syncBuiltinESMExports();
}

afterEach(() => {
  tree = "100 1\n";
  terminals = "";
  failTree = false;
  failTerminals = false;
  commands = [];
});

describe("verified pane resolver", () => {
  it("refuses the only same-cwd pane when neither process nor terminal proves ownership", async () => {
    assert.equal(await resolver.resolveTmuxJumpTarget({ pid: 999, cwd: "/repo" }), undefined);
    assert.ok(commands.some(([command]) => command === "lsof"));
    assert.equal(
      commands.some(([, action]) => action === "capture-pane"),
      false,
    );
  });

  it("does not turn failed ownership queries into a cwd match", async () => {
    failTree = true;
    failTerminals = true;
    assert.equal(await resolver.resolveTmuxJumpTarget({ pid: 999, cwd: "/repo" }), undefined);
  });

  it("keeps a proven process descendant even when its cwd differs", async () => {
    tree = "100 1\n999 100\n";
    const target = await resolver.resolveTmuxJumpTarget({ pid: 999, cwd: "/different" });
    assert.equal(target.match, "pid-tree");
    assert.equal(target.pane.paneId, "%1");
    assert.equal(
      commands.some(([command]) => command === "lsof"),
      false,
    );
  });

  it("accepts a unique terminal owner when the process-tree query is unavailable", async () => {
    failTree = true;
    terminals = "p100\nn/dev/ttys001\np999\nn/dev/ttys001\n";
    const target = await resolver.resolveTmuxJumpTarget({ pid: 999, cwd: "/different" });
    assert.equal(target.match, "tty");
    assert.equal(await resolver.captureTmuxPaneOutput(target), "owned pane content");
    assert.ok(
      commands.some(
        (args) => args[0] === "tmux" && args[1] === "capture-pane" && args.includes("%1"),
      ),
    );
  });
});
