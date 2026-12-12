/**
 * Claude Code `continued-in` handoff resolution.
 *
 * When a conversation moves to a background session, Claude Code ends the old
 * jsonl with `{"type":"continued-in","continuedInSessionId":"<new id>"}` and
 * keeps writing to `<new id>.jsonl` in the same project directory. The pane's
 * process stays alive and its pid.json keeps naming the old session, so a
 * scanner that stops at pid.json shows a conversation that no longer moves.
 */

import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AgentSession } from "../types.js";
import { BoundedMap } from "./bounded-map.js";

/** The record is ~200 bytes; a longer last line is some other event. */
const CONTINUED_IN_TAIL_BYTES = 4096;
const CONTINUED_IN_MAX_HOPS = 8;
/** Also keeps a hostile record from steering the sibling-path join elsewhere. */
const CLAUDE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const continuedInCache = new BoundedMap<
  string,
  { mtimeMs: number; size: number; target: string | undefined }
>(128);

export function clearClaudeContinuationCache(): void {
  continuedInCache.clear();
}

/**
 * The session a jsonl tail hands off to, if its last record is `continued-in`.
 *
 * Only the last record counts: a conversation resumed in place appends after
 * the marker, and from then on the old file is the live one again.
 */
export function parseClaudeContinuedIn(tail: string): string | undefined {
  const lines = tail.split("\n").filter((line) => line.trim());
  const last = lines.at(-1);
  if (!last) return undefined;
  try {
    const entry = JSON.parse(last);
    if (entry?.type !== "continued-in") return undefined;
    const target = entry.continuedInSessionId;
    if (typeof target !== "string" || !CLAUDE_SESSION_ID_RE.test(target)) return undefined;
    if (target === entry.sessionId) return undefined;
    return target;
  } catch {
    return undefined;
  }
}

async function readClaudeContinuedIn(filePath: string): Promise<string | undefined> {
  let fd: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const fileStat = await stat(filePath);
    const cached = continuedInCache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached.target;
    }
    const readSize = Math.min(fileStat.size, CONTINUED_IN_TAIL_BYTES);
    fd = await open(filePath, "r");
    const buf = Buffer.alloc(readSize);
    await fd.read(buf, 0, readSize, fileStat.size - readSize);
    const target = parseClaudeContinuedIn(buf.toString("utf-8"));
    continuedInCache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, target });
    return target;
  } catch {
    return undefined;
  } finally {
    await fd?.close().catch(() => {});
  }
}

export interface ClaudeContinuationTarget {
  sessionId: string;
  filePath: string;
}

/**
 * Follow `continued-in` records from a session file to where the conversation
 * is now. Returns undefined when the file is still the live one.
 *
 * A hop is taken only when the named jsonl exists beside the current one, so
 * the result is always a file that can be read — never a bare id to guess a
 * path for. A cycle or an over-long chain is not evidence of anything and
 * leaves the session where it was.
 */
export async function followClaudeContinuation(
  filePath: string,
): Promise<ClaudeContinuationTarget | undefined> {
  const visited = new Set<string>([filePath]);
  let current: ClaudeContinuationTarget | undefined;
  let currentPath = filePath;

  for (let hop = 0; hop <= CONTINUED_IN_MAX_HOPS; hop++) {
    const target = await readClaudeContinuedIn(currentPath);
    if (!target) return current;
    const nextPath = join(dirname(currentPath), `${target}.jsonl`);
    if (!existsSync(nextPath)) return current;
    if (visited.has(nextPath) || hop === CONTINUED_IN_MAX_HOPS) return undefined;
    visited.add(nextPath);
    current = { sessionId: target, filePath: nextPath };
    currentPath = nextPath;
  }
  return undefined;
}

export interface ClaudeContinuation extends ClaudeContinuationTarget {
  /** PID of the session whose jsonl handed off. */
  pid: number;
}

export interface ClaudeContinuationMerge {
  sessions: AgentSession[];
  /** Handoffs whose target has no live process; the caller reads the file. */
  unowned: ClaudeContinuation[];
}

/**
 * Re-point sessions at the conversation their jsonl handed off to.
 *
 * The process that owns the target is the background job doing the work; the
 * handing-off process is the pane the user looks at. They are one session, so
 * the pane keeps its PID (tmux jumps resolve through it) and takes the
 * conversation's id, tokens, phase and status, while the background process
 * becomes its worker instead of a second row.
 *
 * `isBackgroundOwner` gates that fold. A target owned by an ordinary
 * foreground process is a different pane, and hiding it would lose a session,
 * so that handoff is left untouched.
 */
export function mergeContinuedClaudeSessions(
  sessions: AgentSession[],
  continuations: ClaudeContinuation[],
  isBackgroundOwner: (session: AgentSession) => boolean,
): ClaudeContinuationMerge {
  const byPid = new Map(sessions.map((session) => [session.pid, session]));
  const removed = new Set<number>();
  const adopted = new Set<string>();
  const unowned: ClaudeContinuation[] = [];

  // A pane outranks a background job that also handed off to the same target.
  const ordered = [...continuations].sort((a, b) => {
    const aSession = byPid.get(a.pid);
    const bSession = byPid.get(b.pid);
    return (
      Number(aSession ? isBackgroundOwner(aSession) : true) -
      Number(bSession ? isBackgroundOwner(bSession) : true)
    );
  });

  for (const continuation of ordered) {
    const source = byPid.get(continuation.pid);
    if (!source || removed.has(source.pid)) continue;
    if (source.sessionId === continuation.sessionId) continue;
    if (adopted.has(continuation.sessionId)) continue;

    const owner = [...byPid.values()].find(
      (session) =>
        session.pid !== source.pid &&
        !removed.has(session.pid) &&
        session.agentName === source.agentName &&
        session.status !== "Dead" &&
        session.sessionId === continuation.sessionId,
    );

    if (!owner) {
      adopted.add(continuation.sessionId);
      unowned.push(continuation);
      continue;
    }
    if (!isBackgroundOwner(owner)) continue;

    adopted.add(continuation.sessionId);
    removed.add(owner.pid);
    byPid.set(source.pid, {
      ...source,
      sessionId: owner.sessionId,
      continuedFromSessionId: source.sessionId,
      startedAt: owner.startedAt ?? source.startedAt,
      tokenUsage: owner.tokenUsage,
      model: owner.model,
      sessionMatched: owner.sessionMatched,
      status: owner.status,
      phase: owner.phase,
      lastResponseAt: owner.lastResponseAt,
      lastActivityAt: owner.lastActivityAt,
      observedActivityAt: owner.observedActivityAt,
      inferredBusyAt: owner.inferredBusyAt,
      cpuPercent: source.cpuPercent + owner.cpuPercent,
      memoryMb: source.memoryMb + owner.memoryMb,
      resourceUsageAvailable:
        source.resourceUsageAvailable !== false && owner.resourceUsageAvailable !== false,
      workers: [
        ...(source.workers ?? []),
        {
          pid: owner.pid,
          cpuPercent: owner.cpuPercent,
          memoryMb: owner.memoryMb,
          resourceUsageAvailable: owner.resourceUsageAvailable,
          status: owner.status,
        },
        ...(owner.workers ?? []),
      ],
    });
  }

  return {
    sessions: sessions
      .filter((session) => !removed.has(session.pid))
      .map((session) => byPid.get(session.pid) ?? session),
    unowned,
  };
}
