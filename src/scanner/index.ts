/**
 * AI agent process scanner.
 *
 * Detects running AI coding agents (Claude Code, Codex, Gemini),
 * enriches with session data (tokens, cwd, start time),
 * and determines activity status.
 */

import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import pidusage from "pidusage";
import psList from "ps-list";
import type { MarmonitorConfig } from "../config/index.js";
import { upsertSessionRegistryEntry } from "../output/utils.js";
import type { AgentSession, SessionPhase, TokenUsage } from "../types.js";

// ─── Re-exports (public API) ──────────────────────────────────────

export type { ScanOptions } from "./types.js";
export { detectAgentFromProcessSignature } from "./process.js";
export { propagateWorkerStateToParent } from "./group.js";
export { parseGeminiSessionContent } from "./gemini.js";

// ─── Internal imports ─────────────────────────────────────────────

import { claudeSessionRegistry, sessionEnrichmentCache } from "./cache.js";
import {
  type ClaudeContinuation,
  followClaudeContinuation,
  mergeContinuedClaudeSessions,
} from "./claude-continuation.js";
import { applyClaudeBackgroundJobs, isClaimedClaudeSpare } from "./claude-jobs.js";
import {
  detectClaudePhase,
  getClaudeSessionRoots,
  matchClaudeSessionsByMtime,
  parseClaudeSession,
  parseClaudeSessionIdFromCmd,
  parseClaudeTokens,
  resolveClaudeDeclaredSession,
  resolveClaudeSessionFile,
} from "./claude.js";
import {
  buildCodexBindingKey,
  isCodexThreadHeldElsewhere,
  markMissingCodexBindingsDead,
  selectCodexBindingSession,
  upsertCodexBindingRecord,
} from "./codex-binding-registry.js";
import type { CodexSessionMeta } from "./codex.js";
import {
  codexProcessOriginator,
  detectCodexPhase,
  indexCodexSessions,
  parseCodexSessionIdFromCmd,
  selectCodexSessionForProcess,
} from "./codex.js";
import { promiseAllLimited } from "./concurrency.js";
import { parseGeminiSession } from "./gemini.js";
import { groupByParent } from "./group.js";
import { perfEnd, perfStart } from "./perf.js";
import {
  detectAgentFromProcessSignature as _detectAgent,
  claudeProcessRole,
  detectRuntimeSource,
  getClaudeProcessArguments,
  getProcessCwd,
  getProcessStartTime,
} from "./process.js";
import { classifySessionTier } from "./session-tier.js";
import {
  applyStatusHysteresis,
  detectCliStdoutPhase,
  determineStatus,
  isInferredBusyFresh,
  mergeObservedActivityAt,
  resolveCodexInferredBusyAt,
  resolveEffectiveActivityAt,
} from "./status.js";

import type { ScanOptions } from "./types.js";

// ─── Main Scanner ──────────────────────────────────────────────────

/**
 * Whether a Claude PID belongs in the batch mtime resolution pass (#108).
 *
 * The batch scores candidates against `processStartedAt` inside a known cwd,
 * so a PID missing either is unscorable there. Such a PID must fall through to
 * the per-PID matcher, which still has an mtime-dominance fallback — keeping it
 * in the batch would mark it "resolved to nothing" instead. `ps -o lstart=`
 * failures are cached for PROCESS_START_TTL_MS, so one transient failure would
 * otherwise leave the session unbound for that entire window.
 *
 * NaN must be rejected as firmly as undefined: getProcessStartTime derives the
 * value with `new Date(...).getTime()`, so an unparseable `ps` line yields NaN,
 * and a NaN deltaSec silently passes every `>` threshold comparison.
 */
export function isBatchableClaudeMtimeRequest<
  T extends { cwd?: string; processStartedAt?: number },
>(request: T | null | undefined): request is T {
  if (!request) return false;
  if (!request.cwd || request.cwd === "unknown") return false;
  return Number.isFinite(request.processStartedAt);
}

type ResourceSample = { cpu: number; memory: number };

function hasResourceSample(sample: ResourceSample | undefined): sample is ResourceSample {
  return Boolean(
    sample &&
      Number.isFinite(sample.cpu) &&
      sample.cpu >= 0 &&
      Number.isFinite(sample.memory) &&
      sample.memory >= 0,
  );
}

/**
 * Re-point Claude sessions whose jsonl ended in a `continued-in` record.
 *
 * Runs on the finished session list rather than inside the per-PID matcher:
 * the pane and the background job each bind to their own pid.json there, and
 * only once both are known can they be recognised as one conversation.
 */
async function applyClaudeContinuations(
  sessions: AgentSession[],
  claudePtyHostPids: ReadonlySet<number>,
  config: MarmonitorConfig,
): Promise<AgentSession[]> {
  const continuations: ClaudeContinuation[] = [];
  for (const session of sessions) {
    if (session.agentName !== "Claude Code" || session.status === "Dead") continue;
    if (!session.sessionId || session.cwd === "unknown") continue;
    const filePath = await resolveClaudeSessionFile(
      session.sessionId,
      session.cwd,
      session.startedAt,
      config,
    );
    if (!filePath || !filePath.endsWith(`${session.sessionId}.jsonl`)) continue;
    const target = await followClaudeContinuation(filePath);
    if (target) continuations.push({ pid: session.pid, ...target });
  }
  if (continuations.length === 0) return sessions;

  const merged = mergeContinuedClaudeSessions(
    sessions,
    continuations,
    (session) => session.ppid !== undefined && claudePtyHostPids.has(session.ppid),
  );

  // No live process owns the target, so nothing was scanned for it. Read the
  // conversation the pane now shows straight from its jsonl.
  for (const continuation of merged.unowned) {
    const index = merged.sessions.findIndex((session) => session.pid === continuation.pid);
    const source = merged.sessions[index];
    if (!source) continue;
    upsertSessionRegistryEntry(claudeSessionRegistry, {
      filePath: continuation.filePath,
      sessionId: continuation.sessionId,
      cwd: source.cwd,
      firstSeenOffset: 0,
      source: "claude",
      binding: "direct",
    });
    const tokenData = await parseClaudeTokens(
      continuation.sessionId,
      source.cwd,
      undefined,
      config,
    );
    const phaseResult = await detectClaudePhase(
      continuation.sessionId,
      source.cwd,
      undefined,
      config,
    );
    const observedActivityAt = phaseResult.lastActivityAt ?? source.observedActivityAt;
    const statusBaseAt = observedActivityAt ?? phaseResult.lastResponseAt ?? source.startedAt;
    merged.sessions[index] = {
      ...source,
      sessionId: continuation.sessionId,
      continuedFromSessionId: source.sessionId,
      tokenUsage: tokenData.tokenUsage,
      model: tokenData.model ?? source.model,
      sessionMatched: true,
      phase: phaseResult.phase,
      lastResponseAt: phaseResult.lastResponseAt,
      lastActivityAt: observedActivityAt,
      observedActivityAt,
      status: determineStatus(
        source.resourceUsageAvailable === false ? Number.NaN : source.cpuPercent,
        statusBaseAt ? Date.now() / 1000 - statusBaseAt : undefined,
        true,
        phaseResult.phase,
        config,
        source.agentName,
      ),
    };
  }

  return merged.sessions;
}

/** Scan for all running AI agent sessions */
export async function scanAgents(
  config: MarmonitorConfig,
  options: ScanOptions = {},
): Promise<AgentSession[]> {
  const enrichmentMode = options.enrichmentMode ?? "full";
  const isFullEnrichment = enrichmentMode === "full";
  const codexBindingRegistry = options.codexBindingRegistry;
  const sessionRegistry = options.sessionRegistry;
  const seenPids = new Set<number>();

  // #108: cycle-local guard against same-cwd Claude PID collisions. A
  // sessionId bound to one PID is excluded from later parseClaudeSession
  // candidate pools in the same scan cycle, so two PIDs whose lstart
  // collides in the same second cannot collapse onto the same sessionId.
  // The mutex serializes the matching step itself — without it, parallel
  // promises would each race the claim Set before either could update it.
  const cycleClaimedClaudeSessionIds = new Set<string>();
  let claudeMatchTail: Promise<void> = Promise.resolve();
  const withClaudeMatchLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = claudeMatchTail;
    let releaseLock: () => void = () => {};
    claudeMatchTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    return prev.then(fn).finally(releaseLock);
  };

  perfStart("scanAgents");

  // 1. Find running processes
  perfStart("ps-list");
  const processes = await psList();
  perfEnd("ps-list");

  // Filter to agent processes
  let agentProcesses: Array<{ proc: (typeof processes)[0]; agentName: string }> = [];
  // Pty hosts are not sessions, but being the parent of one is what marks a
  // Claude process as a background job rather than a pane of its own.
  const claudePtyHostPids = new Set<number>();
  const claudeSessionRoots = getClaudeSessionRoots(config);
  for (const proc of processes) {
    const claudeArgs = proc.cmd ? getClaudeProcessArguments(proc.cmd) : undefined;
    const claudeRole = claudeArgs ? claudeProcessRole(claudeArgs) : undefined;
    if (claudeRole === "pty-host") {
      claudePtyHostPids.add(proc.pid);
    }
    const agentName =
      claudeRole === "spare" && isClaimedClaudeSpare(proc.pid, claudeSessionRoots)
        ? "Claude Code"
        : _detectAgent(proc, config);
    if (!agentName) continue;
    if (seenPids.has(proc.pid)) continue;
    seenPids.add(proc.pid);
    agentProcesses.push({ proc, agentName });
  }

  // 2. Batch pidusage
  perfStart("pidusage");
  const pids = agentProcesses.map((a) => a.proc.pid);
  let usageMap: Record<number, ResourceSample> = {};
  if (pids.length > 0) {
    try {
      usageMap = await pidusage(pids);
    } catch {
      // One rejected batch must not erase measurements for every other PID.
      const retried = await Promise.allSettled(pids.map(async (pid) => pidusage(pid)));
      for (let i = 0; i < retried.length; i++) {
        const result = retried[i];
        if (result.status === "fulfilled") usageMap[pids[i]] = result.value;
      }
    }
  }
  perfEnd("pidusage");

  // A successful batch can omit PIDs that exited after the process census.
  // Resolve missing/invalid samples before they can reserve session ownership.
  agentProcesses = agentProcesses.filter(({ proc }) => {
    if (hasResourceSample(usageMap[proc.pid])) return true;
    try {
      process.kill(proc.pid, 0);
      return true;
    } catch (error) {
      // ESRCH proves exit. EPERM proves existence; other failures remain unknown.
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  });

  // 3. Pre-index Codex sessions (once, shared across all Codex processes)
  const codexCwdEntries = isFullEnrichment
    ? await promiseAllLimited(
        agentProcesses
          .filter((item) => item.agentName === "Codex")
          .map((item) => async () => ({
            pid: item.proc.pid,
            cwd: (await getProcessCwd(item.proc.pid)) ?? undefined,
          })),
        4,
      )
    : [];
  const resolvedCodexCwds = codexCwdEntries.flatMap((entry) => (entry ? [entry] : []));
  const activeCodexCwds = [
    ...new Set(
      resolvedCodexCwds.map((entry) => entry.cwd).filter((cwd): cwd is string => Boolean(cwd)),
    ),
  ];
  const codexCwdByPid = new Map(
    resolvedCodexCwds.filter((entry) => entry.cwd).map((entry) => [entry.pid, entry.cwd as string]),
  );
  perfStart("codex-index");
  const codexSessions = isFullEnrichment
    ? await indexCodexSessions(config, { activeCwds: activeCodexCwds })
    : [];
  perfEnd("codex-index");

  // #114: resolve every Codex process's self-declared session before the
  // enrichment loop, so an explicit binding always outranks another process's
  // heuristic guess regardless of the order the loop happens to run in. This
  // mirrors what matchClaudeSessionsByMtime does for Claude.
  const codexArgvSessionIdByPid = new Map<number, string>();
  for (const { proc, agentName } of agentProcesses) {
    if (agentName !== "Codex") continue;
    const declaredId = parseCodexSessionIdFromCmd(proc.cmd);
    if (declaredId) codexArgvSessionIdByPid.set(proc.pid, declaredId);
  }
  const codexArgvReservedSessionIds = new Set(codexArgvSessionIdByPid.values());
  // A CLI can switch threads inside itself (/resume, /new) without its argv
  // changing. Following the switch is only safe when no other process of the
  // same kind runs in the cwd, so count them up front.
  const codexOriginatorByPid = new Map<number, string | undefined>();
  const codexProcessesByCwdOriginator = new Map<string, number>();
  for (const { proc, agentName } of agentProcesses) {
    if (agentName !== "Codex") continue;
    const originator = codexProcessOriginator(proc.cmd);
    codexOriginatorByPid.set(proc.pid, originator);
    const processCwd = codexCwdByPid.get(proc.pid);
    if (!originator || !processCwd) continue;
    const key = `${originator}\0${processCwd}`;
    codexProcessesByCwdOriginator.set(key, (codexProcessesByCwdOriginator.get(key) ?? 0) + 1);
  }
  const cycleClaimedCodexSessionIds = new Set<string>();
  let codexMatchChain: Promise<unknown> = Promise.resolve();
  const withCodexMatchLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = codexMatchChain.then(fn, fn);
    codexMatchChain = next.catch(() => undefined);
    return next;
  };

  const claudeLegacySessionIds = new Set<string>();
  if (isFullEnrichment) {
    const legacySessionIds = await promiseAllLimited(
      agentProcesses
        .filter((item) => item.agentName === "Claude Code")
        .map(({ proc }) => async () => {
          const sessionFile = claudeSessionRoots
            .map((root) => join(root, `${proc.pid}.json`))
            .find((candidate) => existsSync(candidate));
          if (!sessionFile) return undefined;
          try {
            const data = JSON.parse(await readFile(sessionFile, "utf-8"));
            return typeof data.sessionId === "string" ? data.sessionId : undefined;
          } catch {
            return undefined;
          }
        }),
      4,
    );
    for (const sessionId of legacySessionIds) {
      if (sessionId) claudeLegacySessionIds.add(sessionId);
    }
  }

  // Resolve mtime-only Claude sessions as one batch before enrichment. A
  // per-PID resolver is order-dependent: a process whose first message is
  // delayed can claim its sibling's fresher JSONL if it happens to lock first.
  // Legacy PID session files keep their direct path and are not part of this
  // heuristic batch.
  const claudeProcessMeta = isFullEnrichment
    ? (
        await promiseAllLimited(
          agentProcesses
            .filter((item) => item.agentName === "Claude Code")
            .map(({ proc }) => async () => ({
              pid: proc.pid,
              cwd: await getProcessCwd(proc.pid),
              processStartedAt: await getProcessStartTime(proc.pid),
              hasLegacySessionFile: claudeSessionRoots.some((root) =>
                existsSync(join(root, `${proc.pid}.json`)),
              ),
            })),
          4,
        )
      ).flatMap((meta) => (meta ? [meta] : []))
    : [];

  // Ownership context covers every live Claude PID in the cwd, not just the
  // ones this batch can score. A sibling with an unreadable lstart, or one
  // already resolved through pid.json, still owns one of the jsonls there.
  const liveClaudePidCountByCwd = new Map<string, number>();
  for (const meta of claudeProcessMeta) {
    if (!meta.cwd || meta.cwd === "unknown") continue;
    liveClaudePidCountByCwd.set(meta.cwd, (liveClaudePidCountByCwd.get(meta.cwd) ?? 0) + 1);
  }

  // A session id declared in argv stands in for a missing pid.json. Reserve it
  // before the heuristic batch so a sibling in the same cwd cannot be handed
  // the declaring process's jsonl.
  const claudeArgvSessionIdByPid = new Map<number, string>();
  if (isFullEnrichment) {
    const legacyFilePids = new Set(
      claudeProcessMeta.filter((meta) => meta.hasLegacySessionFile).map((meta) => meta.pid),
    );
    for (const { proc, agentName } of agentProcesses) {
      if (agentName !== "Claude Code" || legacyFilePids.has(proc.pid)) continue;
      const declaredId = parseClaudeSessionIdFromCmd(proc.cmd);
      if (declaredId) claudeArgvSessionIdByPid.set(proc.pid, declaredId);
    }
  }

  const claudeMtimeRequests = claudeProcessMeta
    .filter((meta) => !meta.hasLegacySessionFile)
    .flatMap((meta) => (isBatchableClaudeMtimeRequest(meta) ? [meta] : []));
  const claudeMtimeMatches = await matchClaudeSessionsByMtime(claudeMtimeRequests, config, {
    liveClaudePidCountByCwd,
    reservedSessionIds: new Set([...claudeLegacySessionIds, ...claudeArgvSessionIdByPid.values()]),
  });
  const claudeMtimePidSet = new Set(claudeMtimeRequests.map((request) => request.pid));

  // The per-PID matcher's no-start-time fallback picks the most recent jsonl,
  // which is only defensible when nothing else in the cwd could own it. With a
  // sibling present it would hand one pane's session to the other, so those
  // PIDs are refused outright instead.
  const claudeSiblingBlockedPids = new Set(
    claudeProcessMeta
      .filter(
        (meta) =>
          !meta.hasLegacySessionFile &&
          !claudeMtimePidSet.has(meta.pid) &&
          meta.cwd !== undefined &&
          (liveClaudePidCountByCwd.get(meta.cwd) ?? 0) > 1,
      )
      .map((meta) => meta.pid),
  );
  const reservedClaudeSessionIds = new Set([
    ...claudeLegacySessionIds,
    ...claudeArgvSessionIdByPid.values(),
    ...[...claudeMtimeMatches.values()].map((match) => match.sessionId),
  ]);

  // 4. Build sessions with enrichment (concurrency limited)
  const sessionPromises = agentProcesses.map(({ proc, agentName }) => async () => {
    const usage = usageMap[proc.pid];
    const resourceUsageAvailable = hasResourceSample(usage);
    const cpuPercent = resourceUsageAvailable ? Math.round(usage.cpu * 10) / 10 : 0;
    const memoryMb = resourceUsageAvailable
      ? Math.round((usage.memory / (1024 * 1024)) * 10) / 10
      : 0;

    // A failed measurement is not evidence that an observed process is tiny or absent.
    if (resourceUsageAvailable && memoryMb < config.status.minMemoryMb) return null;

    let cwd = "unknown";
    let sessionId: string | undefined;
    let startedAt: number | undefined;
    let processStartedAt: number | undefined;
    let tokenUsage: TokenUsage | undefined;
    let model: string | undefined;
    let sessionMatched = false;
    let phase: SessionPhase;
    let lastResponseAt: number | undefined;
    let lastActivityAt: number | undefined;
    let inferredBusyAt: number | undefined;
    let codexSessionFile: string | undefined;
    const runtimeSource = detectRuntimeSource(agentName, proc.cmd);
    const cacheKey = `${agentName}:${proc.pid}`;
    const cachedEnrichment = sessionEnrichmentCache.get(cacheKey);

    // Determine session tier for differential enrichment
    // #113: tiering intentionally uses the merged time — a process that looks
    // busy should stay hot even while its session file lags behind.
    const tier = cachedEnrichment
      ? classifySessionTier(
          cachedEnrichment.lastActivityAt,
          Date.now() / 1000,
          cpuPercent,
          cachedEnrichment.phase,
        )
      : "hot"; // no cache = first time seeing this session, treat as hot

    // Cold session JSONL mtime check: detect activity without full enrichment
    let coldPromoted = false;
    if (tier === "cold" && cachedEnrichment?.sessionId && agentName === "Claude Code") {
      const regEntry = claudeSessionRegistry.get(cachedEnrichment.sessionId);
      if (regEntry?.filePath) {
        try {
          const fileStat = await stat(regEntry.filePath);
          // #113: compared against a file mtime, so it must use the observed
          // time — a merged one would hide a real write behind an inference.
          // With no observation, 0 promotes the session, which is the safe way
          // to be wrong for a check that only decides whether to look harder.
          const cachedActivity = (cachedEnrichment.observedActivityAt ?? 0) * 1000;
          if (fileStat.mtimeMs > cachedActivity + 1000) {
            coldPromoted = true; // JSONL changed → force enrichment
          }
        } catch {
          // file gone or inaccessible — keep cold
        }
      }
    }

    const useCachedEnrichment =
      cachedEnrichment && !coldPromoted && (!isFullEnrichment || tier === "cold");

    if (useCachedEnrichment) {
      if (cachedEnrichment.cwd) cwd = cachedEnrichment.cwd;
      sessionId = cachedEnrichment.sessionId;
      startedAt = cachedEnrichment.startedAt;
      processStartedAt = cachedEnrichment.processStartedAt;
      tokenUsage = cachedEnrichment.tokenUsage;
      model = cachedEnrichment.model;
      sessionMatched = cachedEnrichment.sessionMatched ?? false;
      phase = cachedEnrichment.phase;
      lastResponseAt = cachedEnrichment.lastResponseAt;
      // #113: restore the observed component, not the merged one — otherwise
      // observedActivityAt below inherits the inference and the every-scan
      // updateRegistry() call writes it to disk. The inference is carried
      // separately so its TTL keeps measuring age since the process last
      // looked busy.
      lastActivityAt = cachedEnrichment.observedActivityAt;
      inferredBusyAt = cachedEnrichment.inferredBusyAt;
    } else if (!isFullEnrichment && !cachedEnrichment) {
      // Existence was established by process detection, not by a file binding.
      // Keep new CLIs unbound until a heavy scan can actually resolve metadata.
      sessionMatched = false;
    } else if (agentName === "Claude Code") {
      // Get cwd and start time early so mtime-based matching can use them
      const processCwd = (await getProcessCwd(proc.pid)) ?? undefined;
      const processStartTime = await getProcessStartTime(proc.pid);
      const preselectedMtimeMatch = claudeMtimePidSet.has(proc.pid)
        ? (claudeMtimeMatches.get(proc.pid) ?? null)
        : claudeSiblingBlockedPids.has(proc.pid)
          ? null
          : undefined;
      // #108: serialize Claude matches and pass the cycle-claim Set in so
      // each PID's match step sees previously bound sessionIds and skips
      // them. parseClaudeSession adds to the Set itself is not enough —
      // a race window between read & add would still let two PIDs win the
      // same sessionId; the mutex closes that window.
      const declaredSessionId = claudeArgvSessionIdByPid.get(proc.pid);
      const claudeData = await withClaudeMatchLock(async () => {
        const declared =
          declaredSessionId && !cycleClaimedClaudeSessionIds.has(declaredSessionId)
            ? await resolveClaudeDeclaredSession(declaredSessionId, processCwd, config)
            : undefined;
        const result =
          declared ??
          (await parseClaudeSession(
            proc.pid,
            processCwd,
            processStartTime,
            config,
            cycleClaimedClaudeSessionIds,
            preselectedMtimeMatch,
            reservedClaudeSessionIds,
          ));
        if (result.sessionId) cycleClaimedClaudeSessionIds.add(result.sessionId);
        return result;
      });
      if (claudeData.cwd) cwd = claudeData.cwd;
      if (cwd === "unknown") cwd = processCwd ?? "unknown";
      sessionId = claudeData.sessionId;
      startedAt = claudeData.startedAt ?? processStartTime;
      tokenUsage = claudeData.tokenUsage;
      model = claudeData.model;
      sessionMatched = claudeData.sessionMatched ?? false;
      lastActivityAt = claudeData.lastActivityAt;

      if (sessionId && cwd) {
        const phaseResult = await detectClaudePhase(sessionId, cwd, startedAt, config);
        phase = phaseResult.phase;
        lastResponseAt = phaseResult.lastResponseAt;
        lastActivityAt = phaseResult.lastActivityAt ?? lastActivityAt;
      }
    } else if (agentName === "Codex") {
      cwd =
        cachedEnrichment?.cwd ??
        codexCwdByPid.get(proc.pid) ??
        (await getProcessCwd(proc.pid)) ??
        "unknown";
      processStartedAt = await getProcessStartTime(proc.pid);

      // #114: serialize so each PID sees what earlier ones claimed. Binding to
      // the wrong session is worse than not binding — a misbound process shows
      // another session's tokens and jumps to its pane — so every step refuses
      // rather than falling through to a guess once a claim exists.
      const originator = codexOriginatorByPid.get(proc.pid);
      const bindingKey = buildCodexBindingKey(proc.pid, processStartedAt);
      const matched = await withCodexMatchLock(async () => {
        const picked = selectCodexSessionForProcess({
          originator,
          // Only the interactive CLI switches threads in place.
          soleInCwd:
            originator === "codex-tui" &&
            codexProcessesByCwdOriginator.get(`${originator}\0${cwd}`) === 1,
          heldElsewhere: codexBindingRegistry
            ? (session) => isCodexThreadHeldElsewhere(codexBindingRegistry, bindingKey, session)
            : undefined,
          declaredSessionId: codexArgvSessionIdByPid.get(proc.pid),
          sessions: codexSessions,
          claimedSessionIds: cycleClaimedCodexSessionIds,
          argvReservedSessionIds: codexArgvReservedSessionIds,
          cwd,
          processStartedAt,
          resolveBinding: codexBindingRegistry
            ? (available) =>
                selectCodexBindingSession(
                  codexBindingRegistry,
                  proc.pid,
                  processStartedAt,
                  cwd,
                  available,
                )
            : undefined,
        });
        if (picked) cycleClaimedCodexSessionIds.add(picked.id);
        return picked;
      });
      if (matched) {
        sessionMatched = true;
        sessionId = matched.id;
        startedAt = matched.timestamp;
        lastActivityAt = mergeObservedActivityAt(
          cachedEnrichment?.observedActivityAt,
          matched.lastActivityAt,
        );
        model = matched.model;
        codexSessionFile = matched.filePath;
        if (matched.totalTokenUsage) {
          tokenUsage = {
            inputTokens: matched.totalTokenUsage.input_tokens,
            outputTokens: matched.totalTokenUsage.output_tokens,
            cacheCreationTokens: 0,
            cacheReadTokens: matched.totalTokenUsage.cached_input_tokens ?? 0,
            totalTokens: matched.totalTokenUsage.total_tokens,
          };
        }
      }

      // Detect phase from session JSONL
      phase = await detectCodexPhase(codexSessionFile, config);
      if (phase !== "permission" && runtimeSource === "cli") {
        phase = (await detectCliStdoutPhase({ pid: proc.pid, cwd }, config)) ?? phase;
      }

      if (codexBindingRegistry && matched) {
        upsertCodexBindingRecord(codexBindingRegistry, {
          pid: proc.pid,
          processStartedAt,
          cwd,
          matched,
        });
      }

      // #113: the CPU/phase inference is kept out of lastActivityAt so it can
      // never be persisted or ratcheted into permanence.
      inferredBusyAt =
        resolveCodexInferredBusyAt(
          cpuPercent,
          phase,
          config.status.activeCpuThreshold,
          agentName,
        ) ?? cachedEnrichment?.inferredBusyAt;
      lastActivityAt = mergeObservedActivityAt(
        cachedEnrichment?.observedActivityAt,
        lastActivityAt,
      );
    } else if (agentName === "Gemini") {
      cwd = cachedEnrichment?.cwd ?? (await getProcessCwd(proc.pid)) ?? "unknown";
      const geminiData = await parseGeminiSession(cwd);
      startedAt = geminiData.startedAt ?? (await getProcessStartTime(proc.pid));
      sessionId = geminiData.sessionId;
      tokenUsage = geminiData.tokenUsage;
      model = geminiData.model;
      phase = geminiData.phase;
      lastResponseAt = geminiData.lastResponseAt;
      lastActivityAt = geminiData.lastActivityAt;
      sessionMatched = geminiData.sessionMatched ?? true;
      if (phase !== "permission") {
        phase = (await detectCliStdoutPhase({ pid: proc.pid, cwd }, config)) ?? phase;
      }
    }

    if (sessionId && sessionRegistry?.has(sessionId)) {
      // The registry only ever stores observed activity (#113), so merging it
      // monotonically is safe — rollout mtimes do not move backwards.
      const persistedLastActivityAt = sessionRegistry.get(sessionId)?.lastActivityAt;
      lastActivityAt = mergeObservedActivityAt(lastActivityAt, persistedLastActivityAt);
    }

    // Everything above tracks observed activity; the inference is layered on
    // only for reporting, and only while it is still fresh.
    if (!isInferredBusyFresh(inferredBusyAt)) inferredBusyAt = undefined;
    const observedActivityAt = lastActivityAt;
    lastActivityAt = resolveEffectiveActivityAt(observedActivityAt, inferredBusyAt);

    if (cwd === "unknown" && isFullEnrichment) {
      cwd = cachedEnrichment?.cwd ?? (await getProcessCwd(proc.pid)) ?? "unknown";
    }

    const statusBaseAt = lastActivityAt ?? lastResponseAt ?? startedAt;
    const elapsed = statusBaseAt ? Date.now() / 1000 - statusBaseAt : undefined;
    const rawStatus = determineStatus(
      resourceUsageAvailable ? cpuPercent : Number.NaN,
      elapsed,
      sessionMatched,
      phase,
      config,
      agentName,
    );
    const status = applyStatusHysteresis(
      rawStatus,
      cachedEnrichment?.status as AgentSession["status"] | undefined,
      elapsed,
      phase,
      agentName,
    );

    // Read git branch from .git/HEAD (full enrichment only, ~0.1ms per session)
    let branch: string | undefined = cachedEnrichment?.branch;
    if (isFullEnrichment && cwd !== "unknown") {
      try {
        const headContent = await readFile(join(cwd, ".git", "HEAD"), "utf-8");
        const trimmed = headContent.trim();
        branch = trimmed.startsWith("ref: refs/heads/") ? trimmed.slice(16) : undefined;
      } catch {
        branch = undefined;
      }
    }

    const session = {
      agentName,
      pid: proc.pid,
      ppid: proc.ppid,
      cwd,
      cpuPercent,
      memoryMb,
      resourceUsageAvailable,
      status,
      startedAt,
      processStartedAt,
      sessionId,
      tokenUsage,
      model,
      sessionMatched,
      phase,
      lastResponseAt,
      lastActivityAt,
      observedActivityAt,
      inferredBusyAt,
      runtimeSource,
      branch,
    } as AgentSession;

    if (isFullEnrichment) {
      sessionEnrichmentCache.set(cacheKey, {
        cwd: session.cwd,
        sessionId: session.sessionId,
        startedAt: session.startedAt,
        processStartedAt: session.processStartedAt,
        tokenUsage: session.tokenUsage,
        model: session.model,
        sessionMatched: session.sessionMatched,
        status: session.status,
        phase: session.phase,
        lastResponseAt: session.lastResponseAt,
        lastActivityAt: session.lastActivityAt,
        observedActivityAt: session.observedActivityAt,
        inferredBusyAt: session.inferredBusyAt,
        runtimeSource: session.runtimeSource,
        branch: session.branch,
      });
    }

    return session;
  });

  const concurrencyLimit = isFullEnrichment ? 8 : 4;
  const results = await promiseAllLimited(sessionPromises, concurrencyLimit);
  const sessions: AgentSession[] = results.filter((s): s is AgentSession => s !== null);

  if (codexBindingRegistry) {
    const aliveCodexKeys = new Set(
      sessions
        .filter((session) => session.agentName === "Codex")
        .map((session) => buildCodexBindingKey(session.pid, session.processStartedAt)),
    );
    markMissingCodexBindingsDead(codexBindingRegistry, aliveCodexKeys);
  }

  // 5. Check for dead sessions (Claude: session file exists but process gone)
  if (config.display.showDead) {
    for (const claudeSessionDir of getClaudeSessionRoots(config)) {
      if (!existsSync(claudeSessionDir)) continue;
      try {
        const files = await readdir(claudeSessionDir);
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          const pid = Number.parseInt(file.replace(".json", ""), 10);
          if (Number.isNaN(pid) || seenPids.has(pid)) continue;

          const isRunning = processes.some((p) => p.pid === pid);
          if (isRunning) continue;

          try {
            const raw = await readFile(join(claudeSessionDir, file), "utf-8");
            const data = JSON.parse(raw);

            let tokenUsage: TokenUsage | undefined;
            let model: string | undefined;
            if (data.sessionId && data.cwd) {
              const tokenData = await parseClaudeTokens(
                data.sessionId,
                data.cwd,
                undefined,
                config,
              );
              tokenUsage = tokenData.tokenUsage;
              model = tokenData.model;
            }

            sessions.push({
              agentName: "Claude Code",
              pid,
              cwd: data.cwd ?? "unknown",
              cpuPercent: 0,
              memoryMb: 0,
              status: "Dead",
              sessionId: data.sessionId,
              startedAt: data.startedAt ? data.startedAt / 1000 : undefined,
              tokenUsage,
              model,
              sessionMatched: true,
            });
          } catch {
            // skip
          }
        }
      } catch {
        // session dir read error
      }
    }
  }

  // 6. Follow `continued-in` handoffs, mark background jobs, then group by parent and sort by config
  const continuedSessions = await applyClaudeContinuations(sessions, claudePtyHostPids, config);
  const jobSessions = await applyClaudeBackgroundJobs(
    continuedSessions,
    claudeSessionRoots,
    config.status.backgroundStaleAfterHours,
  );
  const grouped = groupByParent(jobSessions);

  const sortKey = config.display.sortBy;
  grouped.sort((a, b) => {
    switch (sortKey) {
      case "agent":
        return a.agentName.localeCompare(b.agentName) || a.cwd.localeCompare(b.cwd);
      case "status":
        return a.status.localeCompare(b.status) || a.cwd.localeCompare(b.cwd);
      case "pid":
        return a.pid - b.pid;
      default:
        return a.cwd.localeCompare(b.cwd);
    }
  });

  perfEnd("scanAgents");
  return grouped;
}
