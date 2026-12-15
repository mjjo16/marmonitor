/** Token usage data */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  /** input_tokens from the most recent API response (= current context window size) */
  lastInputTokens?: number;
}

/** Agent session status */
export type SessionStatus = "Active" | "Idle" | "Stalled" | "Unmatched" | "Dead";

/** Agent activity phase (what the AI is doing right now) */
export type SessionPhase = "thinking" | "tool" | "permission" | "done" | undefined;

/** Runtime source / host environment */
export type RuntimeSource = "cli" | "vscode" | "unknown";

export type StatuslineLabelMode = "path" | "tmux" | "auto";

/** Child/worker process info */
export interface WorkerProcess {
  pid: number;
  cpuPercent: number;
  memoryMb: number;
  resourceUsageAvailable?: boolean;
  status: SessionStatus;
}

/** Claude Code background job behind a session (`~/.claude/jobs/<id8>/state.json`). */
export interface BackgroundJobInfo {
  jobId: string;
  /** As the daemon reports it: "working", "done", or a value marmonitor does not know. */
  state: string;
  /** The job's own one-line summary of what it last did. */
  detail?: string;
  tempo?: string;
  /** In-flight tasks plus queued messages. */
  pending: number;
  pendingKinds?: string[];
  /** Epoch seconds since which a done job has been quiet. */
  quietSince?: number;
  /** Done, owes nothing, and quiet past `status.backgroundStaleAfterHours`. Never closed automatically. */
  staleCandidate: boolean;
}

/** Detected AI agent session */
export interface AgentSession {
  agentName: string;
  pid: number;
  ppid?: number;
  cwd: string;
  cpuPercent: number;
  memoryMb: number;
  /** False when resource measurement failed. Numeric resource fields are compatibility placeholders. */
  resourceUsageAvailable?: boolean;
  status: SessionStatus;
  startedAt?: number; // epoch seconds
  processStartedAt?: number; // epoch seconds — OS process start time
  sessionId?: string;
  /** The pid.json session this process handed off from via a `continued-in` record. */
  continuedFromSessionId?: string;
  /** Present when the conversation runs as a Claude Code background job. */
  background?: BackgroundJobInfo;
  lastActivity?: string;
  tokenUsage?: TokenUsage;
  model?: string;
  workers?: WorkerProcess[];
  sessionMatched?: boolean; // true if matched to a session file
  phase?: SessionPhase; // current activity phase
  lastResponseAt?: number; // epoch seconds — last AI response
  lastActivityAt?: number; // epoch seconds — last any event (observed, or a fresh inference)
  /** Observed-only activity: session file / index timestamps, never an inference (#113). */
  observedActivityAt?: number;
  /** Epoch seconds when the process last looked busy by CPU/phase alone (#113). */
  inferredBusyAt?: number;
  runtimeSource?: RuntimeSource;
  branch?: string; // git branch from .git/HEAD
}

/** Agent detection signature */
export interface AgentSignature {
  processNames: string[];
  sessionDir: string;
}

/** System resource snapshot */
export interface SystemInfo {
  cpuPercent: number;
  memoryUsedGb: number;
  memoryTotalGb: number;
  batteryPercent?: number;
  batteryCharging?: boolean;
}
