/**
 * Codex session parsing, indexing, and phase detection.
 */

import { existsSync, readdirSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { indexCodexSessionsFromSqlite } from "./codex-sqlite.js";
import { CODEX_VALUE_OPTIONS, getCodexProcessArguments } from "./process.js";

import type { MarmonitorConfig } from "../config/index.js";
import { resolveRuntimeDataPaths } from "../config/index.js";
import {
  advanceJsonlCursor,
  resolvePhaseFromHistory,
  resolvePhaseWithDecay,
  selectCodexSession,
  updatePhaseHistory,
  upsertSessionRegistryEntry,
} from "../output/utils.js";
import type { SessionPhase } from "../types.js";
import {
  CODEX_INDEX_TTL_MS,
  CODEX_PHASE_RECENT_LINES,
  HOME,
  codexIndexCache,
  codexPhaseCache,
  codexSessionFileCache,
  codexSessionRegistry,
  setCodexIndexCache,
} from "./cache.js";
import type { CodexSessionMeta } from "./cache.js";

export type { CodexSessionMeta } from "./cache.js";

const CODEX_SQLITE_RECENT_DAYS = 7;

function mergeCodexIndexedSessions(
  baseSessions: CodexSessionMeta[],
  incomingSessions: CodexSessionMeta[],
): CodexSessionMeta[] {
  const merged = new Map<string, CodexSessionMeta>();

  for (const session of baseSessions) {
    merged.set(session.id, session);
  }

  for (const session of incomingSessions) {
    const existing = merged.get(session.id);
    if (!existing) {
      merged.set(session.id, session);
      continue;
    }

    merged.set(session.id, {
      ...existing,
      ...session,
      filePath: session.filePath || existing.filePath,
      cwd: session.cwd || existing.cwd,
      timestamp: Math.min(
        existing.timestamp || session.timestamp,
        session.timestamp || existing.timestamp,
      ),
      lastActivityAt:
        Math.max(existing.lastActivityAt ?? 0, session.lastActivityAt ?? 0) || undefined,
      totalTokenUsage:
        session.totalTokenUsage?.total_tokens !== undefined
          ? session.totalTokenUsage
          : existing.totalTokenUsage,
      model: session.model ?? existing.model,
      originator: session.originator ?? existing.originator,
    });
  }

  return [...merged.values()].sort(
    (a, b) => (b.lastActivityAt ?? b.timestamp) - (a.lastActivityAt ?? a.timestamp),
  );
}

export { mergeCodexIndexedSessions };

export function getCodexSessionRoots(config?: MarmonitorConfig): string[] {
  return config
    ? resolveRuntimeDataPaths(config).codexSessions
    : [join(HOME, ".codex", "sessions")];
}

/** Detect Codex session phase from session JSONL */
export async function detectCodexPhase(
  sessionFilePath: string | undefined,
  config?: MarmonitorConfig,
): Promise<SessionPhase> {
  if (!sessionFilePath || !existsSync(sessionFilePath)) return undefined;

  try {
    const fileStat = await stat(sessionFilePath);
    const cached = codexPhaseCache.get(sessionFilePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return config
        ? resolvePhaseWithDecay(
            cached.result.phase,
            cached.result.phase,
            cached.phaseDetectedAtMs,
            config.status.phaseDecay,
          )
        : cached.result.phase;
    }

    const { size } = fileStat;
    const shouldAppend = Boolean(cached) && size >= (cached?.offset ?? 0);
    const readFrom = shouldAppend ? (cached?.offset ?? 0) : 0;
    const previousRemainder = shouldAppend ? (cached?.remainder ?? "") : "";
    const previousLines = shouldAppend ? (cached?.recentLines ?? []) : [];
    const readSize = Math.max(0, size - readFrom);
    const fd = await open(sessionFilePath, "r");
    const buf = Buffer.alloc(readSize);
    await fd.read(buf, 0, readSize, readFrom);
    await fd.close();

    const chunk = buf.toString("utf-8");
    const cursor = advanceJsonlCursor(
      {
        offset: readFrom,
        remainder: previousRemainder,
        recentLines: previousLines,
      },
      chunk,
      CODEX_PHASE_RECENT_LINES,
    );
    const lines = cursor.recentLines;
    let phase: SessionPhase;

    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
      try {
        const entry = JSON.parse(lines[i]);

        if (entry.type === "event_msg") {
          const payloadType = entry.payload?.type;
          if (payloadType === "exec_command" || payloadType === "tool_call") {
            phase = "tool";
            break;
          }
          if (payloadType === "token_count") {
            phase = "done";
            break;
          }
        }

        if (entry.type === "response_item") {
          phase = "thinking";
          break;
        }
      } catch {}
    }
    const decayedPhase = config
      ? resolvePhaseWithDecay(
          phase,
          cached?.result.phase,
          cached?.phaseDetectedAtMs,
          config.status.phaseDecay,
        )
      : phase;
    const resolvedPhase = resolvePhaseFromHistory(decayedPhase, cached?.history ?? [], Date.now());

    const nowMs = Date.now();
    const transition = updatePhaseHistory(
      cached?.result.phase,
      cached?.history ?? [],
      resolvedPhase,
      nowMs,
    );
    codexPhaseCache.set(sessionFilePath, {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      phaseDetectedAtMs: resolvedPhase ? nowMs : cached?.phaseDetectedAtMs,
      offset: cursor.offset,
      remainder: cursor.remainder,
      recentLines: cursor.recentLines,
      previousPhase: transition.previousPhase,
      history: transition.history,
      result: { phase: resolvedPhase },
    });
    return resolvedPhase;
  } catch {
    return undefined;
  }
}

/** Find the latest Codex state SQLite DB path */
function findCodexStateDb(): string | undefined {
  const codexDir = join(homedir(), ".codex");
  try {
    const files = readdirSync(codexDir)
      .filter((f) => f.startsWith("state_") && f.endsWith(".sqlite"))
      .sort()
      .reverse();
    return files.length > 0 ? join(codexDir, files[0]) : undefined;
  } catch {
    return undefined;
  }
}

/** Build index of Codex sessions (SQLite primary, JSONL fallback) */
export async function indexCodexSessions(
  config?: MarmonitorConfig,
  options?: { activeCwds?: string[] },
): Promise<CodexSessionMeta[]> {
  const activeCwds = [...new Set((options?.activeCwds ?? []).filter(Boolean))];
  const hasTargetedFilter = activeCwds.length > 0;

  if (
    !hasTargetedFilter &&
    codexIndexCache &&
    Date.now() - codexIndexCache.builtAt < CODEX_INDEX_TTL_MS
  ) {
    return codexIndexCache.sessions;
  }

  const hasExplicitSessionRoots = Boolean(config?.paths.codexSessions?.length);

  const sqliteSessions: CodexSessionMeta[] = [];

  // Primary: SQLite threads table
  const dbPath = hasExplicitSessionRoots ? undefined : findCodexStateDb();
  if (dbPath) {
    const indexed = await indexCodexSessionsFromSqlite(dbPath, {
      recentUpdatedAfter: Math.floor(Date.now() / 1000) - CODEX_SQLITE_RECENT_DAYS * 86400,
      includeCwds: activeCwds,
    });
    if (indexed.length > 0) {
      // Register sessions for phase detection and cwd lookup
      for (const s of indexed) {
        codexSessionFileCache.set(s.filePath, { ...s, mtimeMs: undefined, size: undefined });
        upsertSessionRegistryEntry(codexSessionRegistry, {
          filePath: s.filePath,
          sessionId: s.id,
          cwd: s.cwd,
          firstSeenOffset: 0,
          startedAt: s.timestamp,
          model: s.model,
          source: "codex",
          binding: "direct",
        });
      }
      sqliteSessions.push(...indexed);
    }
  }

  // Fallback: JSONL directory scan (last 7 days)
  const sessionRoots = getCodexSessionRoots(config);
  if (!sessionRoots.some((sessionsDir) => existsSync(sessionsDir))) return [];

  const metas: CodexSessionMeta[] = [];
  const now = new Date();

  try {
    for (const sessionsDir of sessionRoots) {
      for (let daysBack = 0; daysBack < 7; daysBack++) {
        const d = new Date(now.getTime() - daysBack * 86400000);
        const yyyy = d.getFullYear().toString();
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const dayDir = join(sessionsDir, yyyy, mm, dd);

        if (!existsSync(dayDir)) continue;

        const files = await readdir(dayDir);
        for (const f of files) {
          if (!f.endsWith(".jsonl")) continue;
          const filePath = join(dayDir, f);

          try {
            const fileStat = await stat(filePath);
            const cachedMeta = codexSessionFileCache.get(filePath);
            if (
              cachedMeta?.timestamp &&
              (cachedMeta as CodexSessionMeta & { mtimeMs?: number; size?: number }).mtimeMs ===
                fileStat.mtimeMs &&
              (cachedMeta as CodexSessionMeta & { mtimeMs?: number; size?: number }).size ===
                fileStat.size
            ) {
              metas.push(cachedMeta);
              continue;
            }

            const raw = await readFile(filePath, "utf-8");
            const lines = raw.trim().split("\n");

            const meta: Partial<CodexSessionMeta> = { filePath };
            let lastTokenCount: CodexSessionMeta["totalTokenUsage"];

            for (const line of lines) {
              try {
                const entry = JSON.parse(line);

                if (entry.type === "session_meta") {
                  meta.id = entry.payload?.id;
                  meta.cwd = entry.payload?.cwd;
                  meta.model = entry.payload?.model_provider;
                  if (typeof entry.payload?.originator === "string") {
                    meta.originator = entry.payload.originator;
                  }
                  if (entry.payload?.timestamp) {
                    meta.timestamp = new Date(entry.payload.timestamp).getTime() / 1000;
                  }
                }

                if (entry.type === "turn_context" && entry.payload?.model) {
                  meta.model = entry.payload.model;
                }

                if (entry.type === "event_msg" && entry.payload?.type === "token_count") {
                  lastTokenCount = entry.payload.info.total_token_usage;
                }
              } catch {
                // skip
              }
            }

            if (meta.id && meta.cwd && meta.timestamp) {
              if (hasTargetedFilter && !activeCwds.includes(meta.cwd)) {
                continue;
              }
              const parsed = {
                filePath,
                id: meta.id,
                cwd: meta.cwd,
                timestamp: meta.timestamp,
                lastActivityAt: fileStat.mtimeMs / 1000,
                totalTokenUsage: lastTokenCount,
                model: meta.model,
                originator: meta.originator,
                mtimeMs: fileStat.mtimeMs,
                size: fileStat.size,
              } as CodexSessionMeta & { mtimeMs: number; size: number };
              codexSessionFileCache.set(filePath, parsed);
              upsertSessionRegistryEntry(codexSessionRegistry, {
                filePath,
                sessionId: meta.id,
                cwd: meta.cwd,
                firstSeenOffset: 0,
                startedAt: meta.timestamp,
                model: meta.model,
                source: "codex",
                binding: "direct",
              });
              metas.push(parsed);
            }
          } catch {
            // skip file
          }
        }
      }
    }
  } catch {
    // sessions dir error
  }

  const sessions = mergeCodexIndexedSessions(sqliteSessions, metas);

  setCodexIndexCache({
    builtAt: Date.now(),
    sessions,
  });
  return sessions;
}

const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_SESSION_ID_RE =
  /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const CODEX_BOOLEAN_OPTIONS = new Set([
  "--all",
  "--include-non-interactive",
  "--strict-config",
  "--oss",
  "--approve-for-me",
  "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust",
  "--worktree",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--full-auto",
  "--yolo",
]);

/**
 * Session id a Codex process names in its own command line.
 *
 * This is an identity, not a guess, and it outranks every heuristic. Matching
 * by cwd and nearest start time gets this wrong in the ordinary case of a
 * resumed thread: the process starts today while its session file is dated
 * whenever the thread began, so a newer unrelated session in the same cwd wins
 * the proximity sort and two processes end up on one session (#114).
 */
export function parseCodexSessionIdFromCmd(cmd: string | undefined): string | undefined {
  if (!cmd) return undefined;
  const args = getCodexProcessArguments(cmd);
  if (!args) return undefined;
  let resume = false;
  let declared: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const option = arg.split("=", 1)[0];
    if (arg === "--") return declared;
    if (["--last", "--help", "-h", "--version", "-V"].includes(arg)) return undefined;
    // Image options are variadic; a display string cannot prove where their values end.
    if (option === "--image" || option === "-i") return undefined;
    if (option === "--session-id" || option === "--session_id") {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      if (!value || !CODEX_SESSION_ID_RE.test(value)) return undefined;
      if (declared && declared !== value.toLowerCase()) return undefined;
      declared = value.toLowerCase();
    } else if (CODEX_VALUE_OPTIONS.has(option)) {
      if (!arg.includes("=")) {
        if (args[i + 1] === undefined) return undefined;
        i++;
      }
    } else if (CODEX_BOOLEAN_OPTIONS.has(arg)) {
      // Options may appear before or after the resume subcommand.
    } else if (arg.startsWith("-")) {
      // Unknown options may consume a value. Do not guess a positional boundary.
      return undefined;
    } else if (!resume) {
      if (arg.toLowerCase() !== "resume") return declared;
      resume = true;
    } else {
      const resumed = arg.toLowerCase();
      return CODEX_UUID_RE.test(arg) && (!declared || declared === resumed) ? resumed : undefined;
    }
  }
  return declared;
}

/** Subcommands that run no conversation of their own. */
const CODEX_NON_SESSION_SUBCOMMANDS = new Set([
  "app-server",
  "mcp-server",
  "mcp",
  "login",
  "logout",
  "apply",
  "a",
  "cloud",
  "sandbox",
  "debug",
  "completion",
  "features",
  "help",
  "review",
]);

/**
 * The `originator` a Codex process writes on the threads it runs.
 *
 * The interactive CLI writes "codex-tui" and `codex exec` writes "codex_exec";
 * the desktop app and IDE extensions run their threads in a shared app-server,
 * not in a process marmonitor binds. Undefined means unknown, and then any
 * thread is eligible as before.
 */
export function codexProcessOriginator(cmd: string | undefined): string | undefined {
  if (!cmd) return undefined;
  const args = getCodexProcessArguments(cmd);
  if (!args) return undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const option = arg.split("=", 1)[0];
    if (arg === "--") return undefined;
    if (CODEX_VALUE_OPTIONS.has(option)) {
      if (!arg.includes("=")) i++;
      continue;
    }
    if (CODEX_BOOLEAN_OPTIONS.has(arg)) continue;
    // Unknown options may consume a value. Do not guess a positional boundary.
    if (arg.startsWith("-")) return undefined;
    const subcommand = arg.toLowerCase();
    if (subcommand === "exec" || subcommand === "e") return "codex_exec";
    if (CODEX_NON_SESSION_SUBCOMMANDS.has(subcommand)) return undefined;
    // `resume`, `fork`, or a prompt: the interactive CLI.
    return "codex-tui";
  }
  return "codex-tui";
}

export interface CodexSessionPick {
  declaredSessionId: string | undefined;
  sessions: CodexSessionMeta[];
  claimedSessionIds: ReadonlySet<string>;
  argvReservedSessionIds: ReadonlySet<string>;
  cwd: string;
  processStartedAt: number | undefined;
  resolveBinding?: (available: CodexSessionMeta[]) => CodexSessionMeta | undefined;
  /** From codexProcessOriginator: only threads this kind of process writes are eligible. */
  originator?: string;
  /**
   * No other process of the same originator runs in this cwd, so a thread in
   * it written since this process started can only be this process's.
   */
  soleInCwd?: boolean;
  /** Whether another process holds the thread (see isCodexThreadHeldElsewhere). */
  heldElsewhere?: (session: CodexSessionMeta) => boolean;
}

function originatorMatches(session: CodexSessionMeta, originator: string | undefined): boolean {
  return !originator || !session.originator || session.originator === originator;
}

const activityAt = (session: CodexSessionMeta): number =>
  session.lastActivityAt ?? session.timestamp;

/**
 * The thread this process switched to inside the CLI (`/resume`, `/new`).
 *
 * Nothing on the process changes when it does: the argv still names the
 * thread it started with and the registry still holds the old binding, so
 * without this the row stays on a thread the process stopped writing. When
 * this is the only process of its kind in the cwd, a thread there written
 * after the process started and after the current thread's last write has no
 * other writer to belong to.
 */
function sessionSwitchedTo(
  available: CodexSessionMeta[],
  current: CodexSessionMeta | undefined,
  pick: CodexSessionPick,
): CodexSessionMeta | undefined {
  if (!pick.soleInCwd || pick.processStartedAt === undefined) return undefined;
  const startedAt = pick.processStartedAt;
  const currentAt = current ? activityAt(current) : Number.NEGATIVE_INFINITY;
  let newest: CodexSessionMeta | undefined;
  for (const session of available) {
    if (session.cwd !== pick.cwd || session.id === current?.id) continue;
    if (pick.heldElsewhere?.(session)) continue;
    const at = activityAt(session);
    if (at <= startedAt || at <= currentAt) continue;
    if (!newest || at > activityAt(newest)) newest = session;
  }
  return newest;
}

/**
 * Which session a Codex process owns, in order of how much the answer is
 * actually known (#114).
 *
 * Binding to the wrong session is worse than not binding at all: a misbound
 * process reports another session's tokens and jumps to its pane. So each step
 * refuses instead of falling through to a weaker guess once the strong answer
 * is unavailable.
 *
 *   declared   the id in the process's own command line — an identity
 *   binding    what this exact PID resolved to before, from the registry
 *   heuristic  cwd + nearest start time, the only option left
 *
 * Sessions already claimed this cycle, and sessions another process declared,
 * are removed from the pool before the two weaker steps run — otherwise a guess
 * can steal a session that someone else names outright.
 */
export function selectCodexSessionForProcess(pick: CodexSessionPick): CodexSessionMeta | undefined {
  const { declaredSessionId, sessions, claimedSessionIds } = pick;
  const available = sessions.filter(
    (session) =>
      !claimedSessionIds.has(session.id) &&
      !pick.argvReservedSessionIds.has(session.id) &&
      originatorMatches(session, pick.originator),
  );

  if (declaredSessionId) {
    if (claimedSessionIds.has(declaredSessionId)) return undefined;
    const declared = sessions.find((session) => session.id === declaredSessionId);
    if (!declared) return undefined;
    return sessionSwitchedTo(available, declared, pick) ?? declared;
  }

  const bound = pick.resolveBinding?.(available);
  let current: CodexSessionMeta | undefined;
  if (bound) {
    const bornWith = sessionBornWithProcess(available, pick.cwd, pick.processStartedAt);
    // A persisted binding can be an old heuristic guess. If this process never
    // wrote the bound file but did create a rollout at startup, the rollout wins
    // and the caller's upsert repairs the registry record.
    current =
      bornWith &&
      bornWith.id !== bound.id &&
      pick.processStartedAt !== undefined &&
      activityAt(bound) < pick.processStartedAt - CODEX_START_SLACK_SEC
        ? bornWith
        : bound;
  } else {
    current = matchCodexSession(pick.cwd, pick.processStartedAt, available);
  }
  return sessionSwitchedTo(available, current, pick) ?? current;
}

const CODEX_START_SLACK_SEC = 5;
/** Codex creates its rollout within seconds of process start. */
const CODEX_ROLLOUT_BIRTH_WINDOW_SEC = 60;

/** The one rollout in this cwd created right after the process started, if
 * exactly one exists. Two processes starting together make it ambiguous. */
function sessionBornWithProcess(
  sessions: CodexSessionMeta[],
  cwd: string,
  processStartedAt: number | undefined,
): CodexSessionMeta | undefined {
  if (processStartedAt === undefined) return undefined;
  const born = sessions.filter(
    (session) =>
      session.cwd === cwd &&
      session.timestamp >= processStartedAt - CODEX_START_SLACK_SEC &&
      session.timestamp <= processStartedAt + CODEX_ROLLOUT_BIRTH_WINDOW_SEC,
  );
  return born.length === 1 ? born[0] : undefined;
}

/** Match a Codex process to a session by cwd + closest timestamp */
export function matchCodexSession(
  processCwd: string,
  processStartTime: number | undefined,
  sessions: CodexSessionMeta[],
): CodexSessionMeta | undefined {
  return selectCodexSession(processCwd, processStartTime, sessions);
}
