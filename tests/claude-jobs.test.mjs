/**
 * Claude Code background-job state (MJ-MAR-0004 #115).
 *
 * Observed on Claude Code 2.1.311: finished background sessions stayed in the
 * list for weeks (OP-OPS-0003 from 11-30, OP-OPS-0015 from 12-03, meetings from
 * 12-09) because nothing on the process or in the jsonl says "done". The daemon
 * keeps `~/.claude/jobs/<id8>/state.json` beside `sessions/`; the records below
 * are shaped like those with ids and text replaced.
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getDefaults } from "../dist/config/index.js";
import { formatBackgroundJobLine } from "../dist/output/index.js";
import {
  applyClaudeBackgroundJobs,
  backgroundJobSettlesPhase,
  clearClaudeJobStateCache,
  describeBackgroundJob,
  isClaimedClaudeSpare,
  parseClaudeJobState,
  readClaudeJobState,
} from "../dist/scanner/claude-jobs.js";
import { claudeProcessRole, getClaudeProcessArguments } from "../dist/scanner/process.js";

const SESSION = "2d812f02-1a8d-4f0e-939d-84fc5274bb1c";
const OTHER = "2d812f02-0000-4000-8000-000000000000";
const NOW = Date.parse("2026-12-15T04:00:00.000Z") / 1000;
const HOUR = 3600;
const iso = (sec) => new Date(sec * 1000).toISOString();

const record = (overrides = {}) => ({
  state: "done",
  detail: "스크럼 스레드 답글 3건 게시",
  tempo: "idle",
  inFlight: { tasks: 0, queued: 0, kinds: [] },
  template: "bg",
  sessionId: SESSION,
  daemonShort: "2d812f02",
  updatedAt: iso(NOW - 2 * HOUR),
  lastTerminalAt: iso(NOW - 30 * HOUR),
  ...overrides,
});

async function withClaudeHome(run) {
  const root = join(tmpdir(), `marm-jobs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const sessions = join(root, "sessions");
  await mkdir(sessions, { recursive: true });
  clearClaudeJobStateCache();
  const writeJob = async (job, id8 = SESSION.slice(0, 8)) => {
    await mkdir(join(root, "jobs", id8), { recursive: true });
    await writeFile(join(root, "jobs", id8, "state.json"), JSON.stringify(job));
  };
  try {
    await run({ root, sessions, writeJob });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("parseClaudeJobState", () => {
  it("reads state, detail and what the job still owes", () => {
    const job = parseClaudeJobState(
      record({ inFlight: { tasks: 1, queued: 1, kinds: ["session_cron"] } }),
    );
    assert.equal(job.jobId, "2d812f02");
    assert.equal(job.sessionId, SESSION);
    assert.equal(job.state, "done");
    assert.equal(job.detail, "스크럼 스레드 답글 3건 게시");
    assert.equal(job.pending, 2);
    assert.deepEqual(job.pendingKinds, ["session_cron"]);
    assert.equal(job.lastTerminalAt, NOW - 30 * HOUR);
  });

  it("ignores records that are not background jobs or lack a state", () => {
    assert.equal(parseClaudeJobState(record({ template: "fg" })), undefined);
    assert.equal(parseClaudeJobState(record({ state: undefined })), undefined);
    assert.equal(parseClaudeJobState(record({ sessionId: 42 })), undefined);
    assert.equal(parseClaudeJobState([]), undefined);
    assert.equal(parseClaudeJobState(null), undefined);
  });

  it("treats a missing inFlight as owing nothing and caps the detail", () => {
    const job = parseClaudeJobState(
      record({ inFlight: undefined, detail: `  ${"가".repeat(500)} ` }),
    );
    assert.equal(job.pending, 0);
    assert.equal([...job.detail].length, 200);
  });
});

describe("readClaudeJobState", () => {
  it("reads jobs/<id8>/state.json beside the sessions root", async () => {
    await withClaudeHome(async ({ sessions, writeJob }) => {
      await writeJob(record());
      const job = await readClaudeJobState(SESSION, [sessions]);
      assert.equal(job?.state, "done");
    });
  });

  it("refuses a record whose full session id differs from the 8-digit key", async () => {
    await withClaudeHome(async ({ sessions, writeJob }) => {
      await writeJob(record({ sessionId: OTHER }));
      assert.equal(await readClaudeJobState(SESSION, [sessions]), undefined);
    });
  });

  it("returns nothing for an interactive session with no job", async () => {
    await withClaudeHome(async ({ sessions }) => {
      assert.equal(await readClaudeJobState(SESSION, [sessions]), undefined);
    });
  });
});

describe("describeBackgroundJob", () => {
  const quietSession = { observedActivityAt: NOW - 31 * HOUR };

  it("marks a done job that owes nothing and has been quiet past the threshold", () => {
    const info = describeBackgroundJob(parseClaudeJobState(record()), quietSession, 24, NOW);
    assert.equal(info.staleCandidate, true);
    assert.equal(info.quietSince, NOW - 30 * HOUR);
  });

  it("does not mark a job kept alive on purpose (cron, queued message)", () => {
    for (const inFlight of [
      { tasks: 1, queued: 0, kinds: ["session_cron"] },
      { tasks: 0, queued: 1, kinds: [] },
    ]) {
      const info = describeBackgroundJob(
        parseClaudeJobState(record({ inFlight })),
        quietSession,
        24,
        NOW,
      );
      assert.equal(info.staleCandidate, false);
    }
  });

  it("does not mark a working job, and gives it no quiet time", () => {
    const info = describeBackgroundJob(
      parseClaudeJobState(record({ state: "working" })),
      quietSession,
      24,
      NOW,
    );
    assert.equal(info.staleCandidate, false);
    assert.equal(info.quietSince, undefined);
  });

  it("measures quiet from the later of done and the jsonl's last write", () => {
    const info = describeBackgroundJob(
      parseClaudeJobState(record()),
      { observedActivityAt: NOW - 3 * HOUR },
      24,
      NOW,
    );
    assert.equal(info.quietSince, NOW - 3 * HOUR);
    assert.equal(info.staleCandidate, false);
  });

  it("falls back to updatedAt when the job has no terminal time", () => {
    const info = describeBackgroundJob(
      parseClaudeJobState(record({ lastTerminalAt: undefined, updatedAt: iso(NOW - 40 * HOUR) })),
      {},
      24,
      NOW,
    );
    assert.equal(info.quietSince, NOW - 40 * HOUR);
    assert.equal(info.staleCandidate, true);
  });

  it("turns candidates off at 0 hours", () => {
    const info = describeBackgroundJob(parseClaudeJobState(record()), quietSession, 0, NOW);
    assert.equal(info.staleCandidate, false);
  });
});

describe("backgroundJobSettlesPhase", () => {
  const job = parseClaudeJobState(record());

  it("lets done outrank a thinking/tool phase left over from the last write", () => {
    for (const phase of ["thinking", "tool"]) {
      assert.equal(
        backgroundJobSettlesPhase(job, { phase, observedActivityAt: NOW - 30 * HOUR - 1 }),
        true,
      );
    }
  });

  it("keeps the jsonl's phase when it was written after done (a new turn)", () => {
    assert.equal(
      backgroundJobSettlesPhase(job, { phase: "thinking", observedActivityAt: NOW - HOUR }),
      false,
    );
  });

  it("does not touch a working job, a pending one, or a permission prompt", () => {
    const at = { observedActivityAt: NOW - 31 * HOUR };
    assert.equal(
      backgroundJobSettlesPhase(parseClaudeJobState(record({ state: "working" })), {
        phase: "thinking",
        ...at,
      }),
      false,
    );
    assert.equal(
      backgroundJobSettlesPhase(
        parseClaudeJobState(record({ inFlight: { tasks: 1, queued: 0, kinds: [] } })),
        { phase: "tool", ...at },
      ),
      false,
    );
    assert.equal(backgroundJobSettlesPhase(job, { phase: "permission", ...at }), false);
  });
});

describe("applyClaudeBackgroundJobs", () => {
  const base = {
    agentName: "Claude Code",
    cwd: "/Users/me/.projects/onepredict/meetings",
    cpuPercent: 0,
    memoryMb: 200,
    status: "Stalled",
  };

  it("attaches the job to its session and leaves the rest alone", async () => {
    await withClaudeHome(async ({ sessions, writeJob }) => {
      await writeJob(record());
      const input = [
        {
          ...base,
          pid: 1,
          sessionId: SESSION,
          phase: "thinking",
          observedActivityAt: NOW - 31 * HOUR,
        },
        { ...base, pid: 2, sessionId: "14de24f1-dc9a-4c4a-8707-a29e98e5dfa3", phase: "done" },
        { ...base, pid: 3, sessionId: SESSION, status: "Dead" },
        { ...base, pid: 4, agentName: "Codex", sessionId: SESSION },
      ];
      const [bg, interactive, dead, codex] = await applyClaudeBackgroundJobs(
        input,
        [sessions],
        24,
        NOW,
      );
      assert.equal(bg.background?.jobId, "2d812f02");
      assert.equal(bg.background?.staleCandidate, true);
      assert.equal(bg.phase, "done");
      assert.equal(interactive.background, undefined);
      assert.equal(dead.background, undefined);
      assert.equal(codex.background, undefined);
    });
  });
});

describe("claimed background spares", () => {
  it("counts a spare whose pid.json says it now runs a background job", async () => {
    await withClaudeHome(async ({ sessions }) => {
      await writeFile(
        join(sessions, "43364.json"),
        JSON.stringify({ pid: 43364, kind: "bg", jobId: "2d812f02", sessionId: SESSION }),
      );
      await writeFile(
        join(sessions, "22270.json"),
        JSON.stringify({ pid: 22270, kind: "interactive", sessionId: SESSION }),
      );
      assert.equal(isClaimedClaudeSpare(43364, [sessions]), true);
      assert.equal(isClaimedClaudeSpare(22270, [sessions]), false);
      assert.equal(isClaimedClaudeSpare(51014, [sessions]), false);
    });
  });

  it("refuses a record written for another pid", async () => {
    await withClaudeHome(async ({ sessions }) => {
      await writeFile(
        join(sessions, "43364.json"),
        JSON.stringify({ pid: 1, kind: "bg", jobId: "2d812f02", sessionId: SESSION }),
      );
      assert.equal(isClaimedClaudeSpare(43364, [sessions]), false);
    });
  });

  it("recognises the renamed pty host that runs a spare", () => {
    // argv[0] is the bare `claude`; the lazy path prefix used to run on to the
    // `/claude` after `--`, so this host was never known and its claimed spare
    // could not be folded into the pane it continued from.
    const cmd =
      "claude bg-pty-host --bg-pty-host /tmp/cc-daemon-501/0a0a0a0a/spare/0b0b0b0b.pty.sock 200 50 -- /opt/homebrew/Caskroom/claude-code/2.1.311/claude --bg-spare /tmp/cc-daemon-501/0a0a0a0a/spare/0b0b0b0b.claim.sock";
    const args = getClaudeProcessArguments(cmd);
    assert.ok(args);
    assert.equal(claudeProcessRole(args), "pty-host");
  });

  it("still refuses a command whose first word is something else", () => {
    assert.equal(getClaudeProcessArguments("sh -c /opt/homebrew/bin/claude --resume"), undefined);
    assert.equal(
      getClaudeProcessArguments("claude-wrapper --x /opt/homebrew/bin/claude --resume"),
      undefined,
    );
  });
});

describe("background job display", () => {
  it("defaults the close-candidate threshold to 24 hours", () => {
    assert.equal(getDefaults().status.backgroundStaleAfterHours, 24);
  });

  it("shows state, quiet time, what is pending and the job's summary", () => {
    assert.equal(
      formatBackgroundJobLine(
        {
          jobId: "2d812f02",
          state: "done",
          detail: "스크럼 스레드 답글 3건 게시",
          pending: 0,
          quietSince: NOW - 30 * HOUR,
          staleCandidate: true,
        },
        NOW,
      ),
      "bg 2d812f02 · done · quiet 1d · close candidate · 스크럼 스레드 답글 3건 게시",
    );
    assert.equal(
      formatBackgroundJobLine(
        {
          jobId: "3780d85b",
          state: "done",
          pending: 1,
          pendingKinds: ["session_cron"],
          quietSince: NOW - 2 * HOUR,
          staleCandidate: false,
        },
        NOW,
      ),
      "bg 3780d85b · done · quiet 2h · 1 pending (session_cron)",
    );
  });

  it("shortens a long summary to one line", () => {
    const line = formatBackgroundJobLine(
      {
        jobId: "c52881f8",
        state: "working",
        detail: "가".repeat(100),
        pending: 0,
        staleCandidate: false,
      },
      NOW,
    );
    assert.equal(line, `bg c52881f8 · working · ${"가".repeat(59)}…`);
  });
});
