import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readDaemonSnapshotResult, writeDaemonSnapshot } from "../dist/scanner/daemon-utils.js";

const cliPath = fileURLToPath(new URL("../bin/marmonitor.js", import.meta.url));

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), "marmonitor-snapshot-health-"));
  const daemonDir = join(root, "marmonitor");
  await mkdir(daemonDir);
  const path = join(daemonDir, "daemon-snapshot.json");
  // Every CLI fixture uses its own runtime and configuration, including on Windows.
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
  };
  const cli = (args = ["status", "--json"]) =>
    spawnSync(process.execPath, [cliPath, ...args], {
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
  try {
    const resolved = execFileSync(
      process.execPath,
      ["-e", 'console.log(require("node:os").tmpdir())'],
      {
        env,
        encoding: "utf8",
      },
    ).trim();
    assert.equal(resolved, root);
    await fn({ root, daemonDir, path, cli });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("snapshot health and publication", () => {
  it("distinguishes a fresh zero from stale data and preserves stale evidence", async () => {
    await fixture(async ({ path }) => {
      await writeDaemonSnapshot(path, []);
      const fresh = await readDaemonSnapshotResult(path, 5000);
      assert.equal(fresh.health, "fresh");
      assert.deepEqual(fresh.agents, []);
      const agents = [{ pid: 123, agentName: "Claude Code" }];
      await writeDaemonSnapshot(path, agents);
      const past = new Date(Date.now() - 20_000);
      await utimes(path, past, past);
      const stale = await readDaemonSnapshotResult(path, 5000);
      assert.equal(stale.health, "stale");
      assert.ok(stale.ageMs >= 20_000);
      assert.deepEqual(stale.agents, agents);
    });
  });

  it("distinguishes missing, malformed, wrong-shape and unreadable files", async () => {
    await fixture(async ({ path, daemonDir }) => {
      assert.deepEqual(await readDaemonSnapshotResult(path, 5000), { health: "missing" });
      for (const raw of ["", "[", "{}", "null"]) {
        await writeFile(path, raw);
        assert.deepEqual(await readDaemonSnapshotResult(path, 5000), { health: "invalid" });
      }
      assert.deepEqual(await readDaemonSnapshotResult(daemonDir, 5000), { health: "unreadable" });
    });
  });

  it("never exposes partial JSON to concurrent readers and leaves no temporary files", async () => {
    await fixture(async ({ path, daemonDir }) => {
      await writeDaemonSnapshot(path, [{ generation: -1 }]);
      let reading = true;
      let reads = 0;
      const reader = (async () => {
        while (reading) {
          const data = JSON.parse(await readFile(path, "utf8"));
          assert.ok(Array.isArray(data));
          assert.equal(data.length, 1);
          assert.ok(Number.isInteger(data[0].generation));
          reads++;
        }
      })();
      try {
        for (let generation = 0; generation < 50; generation++) {
          await writeDaemonSnapshot(path, [{ generation, padding: "x".repeat(100_000) }]);
        }
      } finally {
        reading = false;
        await reader;
      }
      assert.ok(reads > 0);
      assert.equal(JSON.parse(await readFile(path, "utf8"))[0].generation, 49);
      assert.deepEqual(await readdir(daemonDir), ["daemon-snapshot.json"]);
    });
  });

  it("keeps the previous generation if serialization fails", async () => {
    await fixture(async ({ path, daemonDir }) => {
      await writeDaemonSnapshot(path, [{ generation: 1 }]);
      await writeDaemonSnapshot(path, [{ unserializable: 1n }]);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [{ generation: 1 }]);
      assert.deepEqual(await readdir(daemonDir), ["daemon-snapshot.json"]);
    });
  });
});

describe("snapshot CLI contract", () => {
  it("returns successful JSON for a fresh empty snapshot", async () => {
    await fixture(async ({ path, cli }) => {
      await writeDaemonSnapshot(path, []);
      const result = cli();
      assert.equal(result.status, 0, result.stderr);
      const body = JSON.parse(result.stdout);
      assert.deepEqual(body.agents, []);
      assert.equal(body.snapshot.health, "fresh");
      assert.ok(body.snapshot.ageMs >= 0);
      const statusline = cli(["--statusline"]);
      assert.equal(statusline.status, 0, statusline.stderr);
      assert.equal(statusline.stdout.trim(), "AI:0");
    });
  });

  it("returns explicit JSON failures without presenting a normal empty inventory", async () => {
    await fixture(async ({ path, cli }) => {
      for (const health of ["missing", "invalid", "stale"]) {
        if (health === "invalid") await writeFile(path, "[");
        if (health === "stale") {
          await writeDaemonSnapshot(path, [{ pid: 123 }]);
          const past = new Date(Date.now() - 20_000);
          await utimes(path, past, past);
        }
        const result = cli();
        assert.equal(result.status, 1, result.stderr);
        const body = JSON.parse(result.stdout);
        assert.equal(body.error, "snapshot-unavailable");
        assert.equal(body.snapshot.health, health);
        assert.equal("agents" in body, false);
        assert.match(result.stderr, new RegExp(`snapshot ${health}`));
        assert.doesNotMatch(result.stderr, /Daemon not running/);
      }
    });
  });

  it("refuses action consumers when the snapshot is stale", async () => {
    await fixture(async ({ path, cli }) => {
      await writeDaemonSnapshot(path, [{ pid: process.pid }]);
      const past = new Date(Date.now() - 20_000);
      await utimes(path, past, past);
      const result = cli(["attention", "--pid", String(process.pid)]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /snapshot stale/);
      assert.equal(result.stdout, "");
    });
  });
});
