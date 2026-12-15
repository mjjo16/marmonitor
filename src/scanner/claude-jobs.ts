/**
 * Claude Code background-job state (`~/.claude/jobs/<id8>/state.json`).
 *
 * A background session keeps running after its work is done: nothing on the
 * process or in the jsonl says "finished", so a done job sat in the session
 * list for weeks looking like any idle pane (MJ-MAR-0004 #115). The daemon
 * records each job's state beside the sessions directory; this module reads it
 * so a row can say it is a background job, what it last reported, and whether
 * it has been done long enough to be worth closing.
 *
 * Observed on Claude Code 2.1.311. The file is not a documented interface, so
 * every field is optional and anything unrecognised leaves the session alone.
 */

import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AgentSession, BackgroundJobInfo } from "../types.js";
import { BoundedMap } from "./bounded-map.js";

/** The daemon names a job by the first 8 hex digits of its session id. */
const JOB_ID_RE = /^[0-9a-f]{8}$/i;
const DETAIL_MAX_CHARS = 200;
/** Slack between the jsonl's last write and the job reaching `done`. */
const TERMINAL_TOLERANCE_SEC = 2;

export interface ClaudeJobState {
  jobId: string;
  sessionId: string;
  state: string;
  detail?: string;
  tempo?: string;
  /** In-flight tasks plus queued messages: anything the job still owes. */
  pending: number;
  pendingKinds: string[];
  /** Epoch seconds the job last reached a terminal state (done). */
  lastTerminalAt?: number;
  updatedAt?: number;
}

function epochSec(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Pull the fields marmonitor uses out of a parsed state.json.
 *
 * Only `template: "bg"` records count: the jobs directory is the daemon's, and
 * a record of some other kind says nothing about a background conversation.
 */
export function parseClaudeJobState(raw: unknown): ClaudeJobState | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const j = raw as Record<string, unknown>;
  if (j.template !== "bg") return undefined;
  if (typeof j.sessionId !== "string" || typeof j.state !== "string" || !j.state) return undefined;
  const jobId = typeof j.daemonShort === "string" ? j.daemonShort : j.sessionId.slice(0, 8);
  if (!JOB_ID_RE.test(jobId)) return undefined;

  const inFlight =
    j.inFlight && typeof j.inFlight === "object" ? (j.inFlight as Record<string, unknown>) : {};
  const kinds = Array.isArray(inFlight.kinds)
    ? inFlight.kinds.filter((kind): kind is string => typeof kind === "string")
    : [];
  const detail =
    typeof j.detail === "string" && j.detail.trim()
      ? j.detail.trim().slice(0, DETAIL_MAX_CHARS)
      : undefined;

  return {
    jobId: jobId.toLowerCase(),
    sessionId: j.sessionId.toLowerCase(),
    state: j.state,
    detail,
    tempo: typeof j.tempo === "string" ? j.tempo : undefined,
    pending: count(inFlight.tasks) + count(inFlight.queued),
    pendingKinds: kinds,
    lastTerminalAt: epochSec(j.lastTerminalAt),
    updatedAt: epochSec(j.updatedAt),
  };
}

/**
 * Whether a `--bg-spare` process has been claimed by a background job.
 *
 * The daemon keeps a pre-warmed spare idle under a pty host. When a job is
 * resumed it can take over the spare instead of starting a process, and the
 * argv still says `--bg-spare` — only the pid.json the spare then writes
 * (`kind: "bg"`, `jobId`, `sessionId`) shows it now runs a conversation. An
 * unclaimed spare writes no pid.json. Ownership of the record (a recycled PID)
 * is judged later by the same check every pid.json binding goes through.
 */
export function isClaimedClaudeSpare(pid: number, sessionRoots: string[]): boolean {
  for (const root of sessionRoots) {
    try {
      const data = JSON.parse(readFileSync(join(root, `${pid}.json`), "utf-8"));
      if (data?.pid !== pid || data?.kind !== "bg") continue;
      if (typeof data.sessionId === "string" && typeof data.jobId === "string") return true;
    } catch {
      // No record under this root.
    }
  }
  return false;
}

const jobStateCache = new BoundedMap<
  string,
  { mtimeMs: number; size: number; job: ClaudeJobState | undefined }
>(64);

export function clearClaudeJobStateCache(): void {
  jobStateCache.clear();
}

/** `jobs/` sits beside each `sessions/` root (both under the Claude home). */
export function claudeJobStatePaths(sessionId: string, sessionRoots: string[]): string[] {
  const jobId = sessionId.slice(0, 8);
  if (!JOB_ID_RE.test(jobId)) return [];
  return sessionRoots.map((root) => join(dirname(root), "jobs", jobId.toLowerCase(), "state.json"));
}

/**
 * The background job running `sessionId`, if the daemon has one on record.
 *
 * The directory is keyed by an 8-digit prefix, so the record's own sessionId
 * must match in full before it is trusted.
 */
export async function readClaudeJobState(
  sessionId: string,
  sessionRoots: string[],
): Promise<ClaudeJobState | undefined> {
  for (const path of claudeJobStatePaths(sessionId, sessionRoots)) {
    try {
      const fileStat = await stat(path);
      const cached = jobStateCache.get(path);
      let job: ClaudeJobState | undefined;
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        job = cached.job;
      } else {
        job = parseClaudeJobState(JSON.parse(await readFile(path, "utf-8")));
        jobStateCache.set(path, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, job });
      }
      if (job && job.sessionId === sessionId.toLowerCase()) return job;
    } catch {
      // Missing or mid-write: try the next root.
    }
  }
  return undefined;
}

/**
 * Describe a session's background job, judging whether it is a close candidate.
 *
 * A candidate is done, owes nothing (a `session_cron` or a queued message
 * keeps it working on purpose), and has been quiet for `staleAfterHours`.
 * Quiet is measured from the later of the job reaching done and the jsonl's
 * last write, so a conversation that moved on without the record catching up
 * is not called finished. `staleAfterHours <= 0` turns candidates off.
 */
export function describeBackgroundJob(
  job: ClaudeJobState,
  session: Pick<AgentSession, "observedActivityAt" | "lastActivityAt">,
  staleAfterHours: number,
  nowSec: number,
): BackgroundJobInfo {
  const done = job.state === "done";
  const activityAt = session.observedActivityAt ?? session.lastActivityAt;
  const doneAt = job.lastTerminalAt ?? job.updatedAt;
  const quietSince = done
    ? Math.max(doneAt ?? Number.NEGATIVE_INFINITY, activityAt ?? Number.NEGATIVE_INFINITY)
    : undefined;
  const quietSinceKnown =
    quietSince !== undefined && Number.isFinite(quietSince) ? quietSince : undefined;
  const staleCandidate =
    done &&
    job.pending === 0 &&
    staleAfterHours > 0 &&
    quietSinceKnown !== undefined &&
    nowSec - quietSinceKnown >= staleAfterHours * 3600;

  return {
    jobId: job.jobId,
    state: job.state,
    ...(job.detail ? { detail: job.detail } : {}),
    ...(job.tempo ? { tempo: job.tempo } : {}),
    pending: job.pending,
    ...(job.pendingKinds.length > 0 ? { pendingKinds: job.pendingKinds } : {}),
    ...(quietSinceKnown !== undefined ? { quietSince: quietSinceKnown } : {}),
    staleCandidate,
  };
}

/**
 * Whether the job's `done` outranks a thinking/tool phase read from the jsonl.
 *
 * The phase reader sees only the transcript, and a turn whose last record is
 * a tool result or an unfinished assistant message reads as still running
 * until the decay window passes. The job reaching done after that last write
 * settles it. A write after done means a new turn, so the jsonl wins then.
 */
export function backgroundJobSettlesPhase(
  job: ClaudeJobState,
  session: Pick<AgentSession, "phase" | "observedActivityAt" | "lastActivityAt">,
): boolean {
  if (session.phase !== "thinking" && session.phase !== "tool") return false;
  if (job.state !== "done" || job.pending > 0 || job.lastTerminalAt === undefined) return false;
  const activityAt = session.observedActivityAt ?? session.lastActivityAt;
  if (activityAt === undefined) return false;
  return job.lastTerminalAt + TERMINAL_TOLERANCE_SEC >= activityAt;
}

/** Attach background-job state to Claude sessions whose conversation is a job. */
export async function applyClaudeBackgroundJobs(
  sessions: AgentSession[],
  sessionRoots: string[],
  staleAfterHours: number,
  nowSec = Date.now() / 1000,
): Promise<AgentSession[]> {
  const result: AgentSession[] = [];
  for (const session of sessions) {
    if (session.agentName !== "Claude Code" || session.status === "Dead" || !session.sessionId) {
      result.push(session);
      continue;
    }
    const job = await readClaudeJobState(session.sessionId, sessionRoots);
    if (!job) {
      result.push(session);
      continue;
    }
    const phase = backgroundJobSettlesPhase(job, session) ? "done" : session.phase;
    result.push({
      ...session,
      phase,
      background: describeBackgroundJob(job, session, staleAfterHours, nowSec),
    });
  }
  return result;
}
