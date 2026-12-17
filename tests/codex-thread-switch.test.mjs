/**
 * A Codex CLI that switches threads inside itself (MJ-MAR-0004).
 *
 * Reproduced on 2026-12-17 with Codex CLI 0.167.1 in a scratch directory. One
 * TUI (PID 22636, started 13:26:56) wrote thread A, then `/new` moved it to B,
 * and later `/resume` took it back. Nothing on the process changed: no resume
 * id in argv, no open rollout file, and the TUI hands every turn to the shared
 * `codex app-server` daemon, so even Codex's own logs carry the daemon's PID.
 * The registry kept the first binding, and marmonitor showed A for as long as
 * the process lived. A fresh TUI with no thread of its own was also bound to an
 * unrelated `codex exec` thread in the same cwd.
 *
 * What did change is the thread row: its `updated_at` moves when the process
 * writes it, and its `originator` says which client wrote it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCodexBindingKey,
  isCodexThreadHeldElsewhere,
} from "../dist/scanner/codex-binding-registry.js";
import { codexProcessOriginator, selectCodexSessionForProcess } from "../dist/scanner/codex.js";

const CWD = "/private/tmp/codex-repro";
const START = 1797481616; // PID 22636

const thread = (id, timestamp, lastActivityAt, originator = "codex-tui") => ({
  id,
  cwd: CWD,
  timestamp,
  lastActivityAt,
  originator,
  filePath: `/r/${id}.jsonl`,
});
// Values from the state database after `/new` moved the process from A to B.
const EXEC = thread("01a28240-acd7-7733-a90d-2d81313bcac9", 1797481606, 1797481610, "codex_exec");
const A = thread("01a28241-08f4-7330-b40a-cb41f7fb75dd", 1797481629, 1797481668);
const B = thread("01a28242-4b23-7363-a9a3-5bf5d8f69e09", 1797481712, 1797481718);

const pick = (overrides) =>
  selectCodexSessionForProcess({
    declaredSessionId: undefined,
    sessions: [EXEC, A, B],
    claimedSessionIds: new Set(),
    argvReservedSessionIds: new Set(),
    cwd: CWD,
    processStartedAt: START,
    originator: "codex-tui",
    soleInCwd: true,
    ...overrides,
  });

describe("codexProcessOriginator", () => {
  it("reads the interactive CLI", () => {
    assert.equal(
      codexProcessOriginator(
        "/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
      ),
      "codex-tui",
    );
    assert.equal(codexProcessOriginator("node /opt/homebrew/bin/codex resume"), "codex-tui");
    assert.equal(codexProcessOriginator('codex -m gpt-5 "fix the exec bug"'), "codex-tui");
  });

  it("reads codex exec around options", () => {
    assert.equal(codexProcessOriginator('codex exec "reply ok"'), "codex_exec");
    assert.equal(codexProcessOriginator("codex -c model=x e --json hi"), "codex_exec");
  });

  it("knows nothing about servers and unknown options", () => {
    assert.equal(codexProcessOriginator("codex app-server --listen unix://"), undefined);
    assert.equal(codexProcessOriginator("codex --future-flag exec"), undefined);
    assert.equal(codexProcessOriginator("vim codex"), undefined);
  });
});

describe("a CLI switching threads in place", () => {
  it("follows /new to the thread written since", () => {
    assert.equal(pick({ sessions: [EXEC, A], resolveBinding: () => A }).id, A.id);
    assert.equal(pick({ resolveBinding: () => A }).id, B.id);
  });

  it("follows /resume back to an older thread once it is written", () => {
    const resumedA = { ...A, lastActivityAt: 1797482137 };
    assert.equal(pick({ sessions: [EXEC, resumedA, B], resolveBinding: () => B }).id, A.id);
  });

  it("follows a switch away from the thread named in argv", () => {
    assert.equal(
      pick({ declaredSessionId: A.id, argvReservedSessionIds: new Set([A.id]) }).id,
      B.id,
    );
  });

  it("still refuses a declared thread that is not indexed", () => {
    assert.equal(pick({ declaredSessionId: "01a2ffff-0000-7000-8000-000000000000" }), undefined);
  });

  it("does not switch when another CLI shares the cwd", () => {
    assert.equal(pick({ soleInCwd: false, resolveBinding: () => A }).id, A.id);
  });

  it("does not switch to a thread last written before the process started", () => {
    const early = thread("01a2823f-0000-7000-8000-000000000000", START - 600, START - 60);
    assert.equal(pick({ sessions: [early, A], resolveBinding: () => A }).id, A.id);
  });

  it("does not switch to a thread another process holds", () => {
    assert.equal(
      pick({ resolveBinding: () => A, heldElsewhere: (session) => session.id === B.id }).id,
      A.id,
    );
  });
});

describe("threads from another kind of client", () => {
  it("keeps a CLI off codex exec threads", () => {
    // 22636 before its first turn: the only thread in the cwd was an exec one.
    assert.equal(pick({ sessions: [EXEC], soleInCwd: false }), undefined);
  });

  it("keeps a CLI off desktop app threads it could otherwise follow", () => {
    const desktop = { ...B, originator: "Codex Desktop" };
    assert.equal(pick({ sessions: [A, desktop], resolveBinding: () => A }).id, A.id);
  });

  it("lets unknown originators through as before", () => {
    const legacy = { ...EXEC, originator: undefined };
    assert.equal(pick({ sessions: [legacy], soleInCwd: false }).id, EXEC.id);
    assert.equal(pick({ sessions: [EXEC], originator: undefined, soleInCwd: false }).id, EXEC.id);
  });
});

describe("isCodexThreadHeldElsewhere", () => {
  const own = buildCodexBindingKey(73671, 1797482300);
  const q = buildCodexBindingKey(63512, 1797482196);
  // Q ran in the same cwd, wrote its thread until 1797482225 and exited.
  const Q = thread("01a28249-e4d4-0000-7000-000000000000", 1797482210, 1797482225);
  const registry = (record) =>
    new Map([
      [
        q,
        {
          pid: 63512,
          processStartedAt: 1797482196,
          cwd: CWD,
          threadId: Q.id,
          rolloutPath: Q.filePath,
          lastVerifiedAt: 1797482260,
          confidence: "high",
          unstableCount: 0,
          ...record,
        },
      ],
    ]);

  it("holds a thread for a live process", () => {
    assert.equal(isCodexThreadHeldElsewhere(registry({}), own, Q), true);
  });

  it("holds a thread an exited process wrote last", () => {
    assert.equal(isCodexThreadHeldElsewhere(registry({ deadAt: 1797482276 }), own, Q), true);
  });

  it("frees a thread written after its process exited", () => {
    const resumed = { ...Q, lastActivityAt: 1797482355 };
    assert.equal(isCodexThreadHeldElsewhere(registry({ deadAt: 1797482276 }), own, resumed), false);
  });

  it("never counts the process's own record", () => {
    assert.equal(isCodexThreadHeldElsewhere(registry({}), q, Q), false);
  });
});
