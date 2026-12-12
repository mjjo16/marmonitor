/**
 * Regression tests for Claude Code background-session handoffs (MJ-MAR-0004).
 *
 * Observed live on Claude Code 2.1.311: when a pane's conversation moves to a
 * background session, the old jsonl ends with a `continued-in` record, the
 * pane's process and pid.json keep naming the old session, and the new one
 * runs under `claude daemon run` → `claude --bg-pty-host <sock> ... --` →
 * `claude --session-id <new> --fork-session --resume <old jsonl>`. All three
 * matched the Claude signature, so the conversation was folded under the
 * daemon as a worker and the pane kept showing a session that no longer moved.
 * The command lines below are those processes with paths shortened.
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getDefaults } from "../dist/config/index.js";
import { claudeProjectDirCache, claudeSessionRegistry } from "../dist/scanner/cache.js";
import {
  clearClaudeContinuationCache,
  followClaudeContinuation,
  mergeContinuedClaudeSessions,
  parseClaudeContinuedIn,
} from "../dist/scanner/claude-continuation.js";
import {
  parseClaudeSessionIdFromCmd,
  resolveClaudeDeclaredSession,
} from "../dist/scanner/claude.js";
import { detectAgentFromProcessSignature } from "../dist/scanner/process.js";

const config = getDefaults();
const BIN = "/opt/homebrew/Caskroom/claude-code/2.1.311/claude";
const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const NEWER = "33333333-3333-4333-8333-333333333333";

const DAEMON_CMD = `${BIN} daemon run --origin transient --spawned-by {"label":"claude","cwd":"/Users/me/work","pid":4242}`;
const SESSION_CMD = `${BIN} --session-id ${NEW} --fork-session --resume /Users/me/.claude/projects/-Users-me-work/${OLD}.jsonl --model opus --permission-mode auto`;
const PTY_HOST_CMD = `${BIN} --bg-pty-host /tmp/cc-daemon-501/0a0a0a0a/pty/22222222.sock 122 88 -- ${SESSION_CMD}`;
const SPARE_HOST_CMD = `claude bg-pty-host --bg-pty-host /tmp/cc-daemon-501/0a0a0a0a/spare/0b0b0b0b.pty.sock 200 50 -- ${BIN} --bg-spare /tmp/cc-daemon-501/0a0a0a0a/spare/0b0b0b0b.claim.sock`;
const SPARE_CMD =
  "claude bg-spare --bg-spare /tmp/cc-daemon-501/0a0a0a0a/spare/0b0b0b0b.claim.sock";

const continuedIn = (from, to) =>
  `${JSON.stringify({ type: "continued-in", timestamp: "2026-12-11T04:24:53.514Z", sessionId: from, continuedInSessionId: to })}\n`;
const userLine = (sessionId, cwd = "/Users/me/work") =>
  `${JSON.stringify({ sessionId, cwd, timestamp: "2026-12-10T00:00:00.000Z", type: "user", message: { content: "hi" } })}\n`;

async function withProjectDir(run) {
  const root = join(tmpdir(), `marm-continued-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const cwd = join(root, "work");
  const projectsRoot = join(root, "projects");
  const projectDir = join(projectsRoot, cwd.replace(/[/.]/g, "-"));
  await mkdir(projectDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  claudeSessionRegistry.clear();
  claudeProjectDirCache.clear();
  clearClaudeContinuationCache();
  try {
    await run({
      cwd,
      projectDir,
      config: {
        ...config,
        paths: { ...config.paths, claudeProjects: [projectsRoot], claudeSessions: [] },
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("Claude background runtime process roles", () => {
  for (const cmd of [DAEMON_CMD, PTY_HOST_CMD, SPARE_HOST_CMD, SPARE_CMD]) {
    it(`excludes ${cmd.slice(0, 70)}`, () => {
      assert.equal(detectAgentFromProcessSignature({ name: "claude", cmd }, config), null);
    });
  }

  const sessions = [
    SESSION_CMD,
    "claude",
    "claude -c --chrome",
    "/usr/local/bin/claude 'explain daemon run and --bg-pty-host'",
    "/usr/local/bin/claude --model opus daemon",
  ];
  for (const cmd of sessions) {
    it(`keeps ${cmd.slice(0, 70)}`, () => {
      assert.equal(detectAgentFromProcessSignature({ name: "claude", cmd }, config), "Claude Code");
    });
  }
});

describe("parseClaudeSessionIdFromCmd", () => {
  it("reads the id a background session was launched with", () => {
    assert.equal(parseClaudeSessionIdFromCmd(SESSION_CMD), NEW);
    assert.equal(parseClaudeSessionIdFromCmd(`claude --session-id=${NEW.toUpperCase()}`), NEW);
    assert.equal(
      parseClaudeSessionIdFromCmd(
        `/usr/bin/node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --session-id ${NEW}`,
      ),
      NEW,
    );
  });

  it("does not take the id of the process a pty host wraps", () => {
    assert.equal(parseClaudeSessionIdFromCmd(PTY_HOST_CMD), undefined);
  });

  it("refuses anything it cannot read as one session id", () => {
    assert.equal(parseClaudeSessionIdFromCmd("claude"), undefined);
    assert.equal(parseClaudeSessionIdFromCmd("claude --session-id not-a-uuid"), undefined);
    assert.equal(
      parseClaudeSessionIdFromCmd(`claude --session-id ${NEW} --session-id ${OLD}`),
      undefined,
    );
    assert.equal(parseClaudeSessionIdFromCmd(`claude -- --session-id ${NEW}`), undefined);
    assert.equal(parseClaudeSessionIdFromCmd(`/usr/bin/codex --session-id ${NEW}`), undefined);
  });
});

describe("parseClaudeContinuedIn", () => {
  it("returns the target when the last record is continued-in", () => {
    assert.equal(parseClaudeContinuedIn(userLine(OLD) + continuedIn(OLD, NEW)), NEW);
    // A tail that starts mid-record still ends on a whole line.
    assert.equal(parseClaudeContinuedIn(`ostUSD":1.5}}\n${continuedIn(OLD, NEW)}\n`), NEW);
  });

  it("ignores a marker the conversation has since written past", () => {
    assert.equal(parseClaudeContinuedIn(continuedIn(OLD, NEW) + userLine(OLD)), undefined);
  });

  it("ignores targets that are not a session id", () => {
    assert.equal(parseClaudeContinuedIn(continuedIn(OLD, "../../etc/passwd")), undefined);
    assert.equal(parseClaudeContinuedIn(continuedIn(OLD, OLD)), undefined);
    assert.equal(parseClaudeContinuedIn('{"type":"continued-in"}\n'), undefined);
    assert.equal(parseClaudeContinuedIn(""), undefined);
  });
});

describe("followClaudeContinuation", () => {
  it("follows a handoff to the sibling jsonl", async () => {
    await withProjectDir(async ({ projectDir }) => {
      const oldPath = join(projectDir, `${OLD}.jsonl`);
      await writeFile(oldPath, userLine(OLD) + continuedIn(OLD, NEW));
      await writeFile(join(projectDir, `${NEW}.jsonl`), userLine(NEW));
      assert.deepEqual(await followClaudeContinuation(oldPath), {
        sessionId: NEW,
        filePath: join(projectDir, `${NEW}.jsonl`),
      });
    });
  });

  it("follows a chain to its end", async () => {
    await withProjectDir(async ({ projectDir }) => {
      const oldPath = join(projectDir, `${OLD}.jsonl`);
      await writeFile(oldPath, userLine(OLD) + continuedIn(OLD, NEW));
      await writeFile(join(projectDir, `${NEW}.jsonl`), userLine(NEW) + continuedIn(NEW, NEWER));
      await writeFile(join(projectDir, `${NEWER}.jsonl`), userLine(NEWER));
      assert.equal((await followClaudeContinuation(oldPath))?.sessionId, NEWER);
    });
  });

  it("stays put when the file is still live or the target is missing", async () => {
    await withProjectDir(async ({ projectDir }) => {
      const livePath = join(projectDir, `${NEW}.jsonl`);
      await writeFile(livePath, userLine(NEW));
      assert.equal(await followClaudeContinuation(livePath), undefined);

      const oldPath = join(projectDir, `${OLD}.jsonl`);
      await writeFile(oldPath, userLine(OLD) + continuedIn(OLD, NEWER));
      assert.equal(await followClaudeContinuation(oldPath), undefined);
    });
  });

  it("refuses a cycle", async () => {
    await withProjectDir(async ({ projectDir }) => {
      const oldPath = join(projectDir, `${OLD}.jsonl`);
      await writeFile(oldPath, userLine(OLD) + continuedIn(OLD, NEW));
      await writeFile(join(projectDir, `${NEW}.jsonl`), userLine(NEW) + continuedIn(NEW, OLD));
      assert.equal(await followClaudeContinuation(oldPath), undefined);
    });
  });

  it("re-reads a file that changed after it was cached", async () => {
    await withProjectDir(async ({ projectDir }) => {
      const oldPath = join(projectDir, `${OLD}.jsonl`);
      await writeFile(oldPath, userLine(OLD));
      await writeFile(join(projectDir, `${NEW}.jsonl`), userLine(NEW));
      assert.equal(await followClaudeContinuation(oldPath), undefined);
      await writeFile(oldPath, userLine(OLD) + continuedIn(OLD, NEW));
      assert.equal((await followClaudeContinuation(oldPath))?.sessionId, NEW);
    });
  });
});

describe("mergeContinuedClaudeSessions", () => {
  const PTY_HOST_PID = 43356;
  const isBackgroundOwner = (session) => session.ppid === PTY_HOST_PID;
  const pane = (overrides = {}) => ({
    agentName: "Claude Code",
    pid: 65523,
    ppid: 64264,
    cwd: "/Users/me/work",
    cpuPercent: 1,
    memoryMb: 300,
    status: "Idle",
    phase: "thinking",
    sessionId: OLD,
    sessionMatched: true,
    tokenUsage: { totalTokens: 100 },
    lastActivityAt: 1000,
    ...overrides,
  });
  const job = (overrides = {}) => ({
    agentName: "Claude Code",
    pid: 43375,
    ppid: PTY_HOST_PID,
    cwd: "/Users/me/work",
    cpuPercent: 20,
    memoryMb: 500,
    status: "Active",
    phase: "tool",
    sessionId: NEW,
    sessionMatched: true,
    tokenUsage: { totalTokens: 900 },
    lastActivityAt: 5000,
    observedActivityAt: 5000,
    ...overrides,
  });
  const handoff = { pid: 65523, sessionId: NEW, filePath: `/p/${NEW}.jsonl` };

  it("shows the pane as the conversation its background job is running", () => {
    const result = mergeContinuedClaudeSessions([pane(), job()], [handoff], isBackgroundOwner);
    assert.equal(result.sessions.length, 1);
    assert.deepEqual(result.unowned, []);
    const [merged] = result.sessions;
    // The pane PID is what tmux jumps resolve through.
    assert.equal(merged.pid, 65523);
    assert.equal(merged.sessionId, NEW);
    assert.equal(merged.continuedFromSessionId, OLD);
    assert.equal(merged.status, "Active");
    assert.equal(merged.phase, "tool");
    assert.equal(merged.tokenUsage.totalTokens, 900);
    assert.equal(merged.lastActivityAt, 5000);
    assert.equal(merged.cpuPercent, 21);
    assert.equal(merged.memoryMb, 800);
    assert.deepEqual(
      merged.workers.map((worker) => worker.pid),
      [43375],
    );
  });

  it("leaves both rows when the target belongs to another pane", () => {
    const other = job({ ppid: 777 });
    const result = mergeContinuedClaudeSessions([pane(), other], [handoff], isBackgroundOwner);
    assert.equal(result.sessions.length, 2);
    assert.equal(result.sessions[0].sessionId, OLD);
    assert.deepEqual(result.unowned, []);
  });

  it("reports a handoff whose target has no live process", () => {
    const result = mergeContinuedClaudeSessions([pane()], [handoff], isBackgroundOwner);
    assert.equal(result.sessions[0].sessionId, OLD);
    assert.deepEqual(result.unowned, [handoff]);
  });

  it("gives one target to one session, the pane first", () => {
    const stale = job({ pid: 50000, sessionId: NEWER });
    const result = mergeContinuedClaudeSessions(
      [stale, pane(), job()],
      [{ ...handoff, pid: 50000 }, handoff],
      isBackgroundOwner,
    );
    assert.deepEqual(
      result.sessions.map((session) => [session.pid, session.sessionId]),
      [
        [50000, NEWER],
        [65523, NEW],
      ],
    );
  });

  it("does not adopt a dead record", () => {
    const result = mergeContinuedClaudeSessions(
      [pane(), job({ status: "Dead" })],
      [handoff],
      isBackgroundOwner,
    );
    assert.equal(result.sessions.length, 2);
    assert.deepEqual(result.unowned, [handoff]);
  });
});

describe("resolveClaudeDeclaredSession", () => {
  it("binds to the declared jsonl even though its history predates the process", async () => {
    await withProjectDir(async ({ cwd, projectDir, config: fixtureConfig }) => {
      // A forked session opens with title records and the copied history.
      await writeFile(
        join(projectDir, `${NEW}.jsonl`),
        `${JSON.stringify({ type: "custom-title", customTitle: "t", sessionId: NEW })}\n${JSON.stringify(
          {
            sessionId: NEW,
            cwd,
            timestamp: "2026-12-01T00:00:00.000Z",
            type: "assistant",
            message: { model: "m", usage: { input_tokens: 7, output_tokens: 5 } },
          },
        )}\n`,
      );
      await writeFile(join(projectDir, `${OLD}.jsonl`), userLine(OLD, cwd));
      const result = await resolveClaudeDeclaredSession(NEW, cwd, fixtureConfig);
      assert.equal(result.sessionId, NEW);
      assert.equal(result.sessionMatched, true);
      assert.equal(result.cwd, cwd);
      assert.equal(result.tokenUsage.totalTokens, 12);
    });
  });

  it("returns nothing before the declared session has a jsonl", async () => {
    await withProjectDir(async ({ cwd, projectDir, config: fixtureConfig }) => {
      await writeFile(join(projectDir, `${OLD}.jsonl`), userLine(OLD, cwd));
      assert.equal(await resolveClaudeDeclaredSession(NEW, cwd, fixtureConfig), undefined);
    });
  });
});
