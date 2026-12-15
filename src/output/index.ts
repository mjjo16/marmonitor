import chalk from "chalk";
import * as si from "systeminformation";
import { partitionSessions } from "../sessions.js";
import type { TmuxJumpResult } from "../tmux/index.js";
import { resolveAgentTmuxTargets } from "../tmux/index.js";
import type {
  AgentSession,
  BackgroundJobInfo,
  SessionPhase,
  StatuslineLabelMode,
  SystemInfo,
  TokenUsage,
  WorkerProcess,
} from "../types.js";
import {
  type BadgeStyle,
  type StatuslineFormat,
  buildAttentionFocusText,
  buildAttentionItems,
  buildJumpAttentionItems,
  buildStatuslineSummary,
  buildTmuxAttentionPills,
  buildTmuxBadgeBar,
  compactDirLabel,
  compactStatuslineDirLabel,
  formatElapsed,
  formatTokens,
  resolveStatuslineDetailLayout,
  serializeWeztermPills,
  shortenPath,
} from "./utils.js";

/** Collect system resource info */
export async function getSystemInfo(): Promise<SystemInfo> {
  const [cpu, mem, battery] = await Promise.all([si.currentLoad(), si.mem(), si.battery()]);

  const info: SystemInfo = {
    cpuPercent: Math.round(cpu.currentLoad * 10) / 10,
    memoryUsedGb: Math.round((mem.used / 1024 ** 3) * 10) / 10,
    memoryTotalGb: Math.round(mem.total / 1024 ** 3),
  };

  if (battery.hasBattery) {
    info.batteryPercent = battery.percent;
    info.batteryCharging = battery.isCharging;
  }

  return info;
}

// shortenPath, formatElapsed, formatTokens imported from ./utils.js

let monoMode = false;

/** Apply badge style to terminal chalk output: mono uses bold/dim only */
export function applyTerminalStyle(badgeStyle: BadgeStyle): void {
  monoMode =
    badgeStyle === "basic-mono" || badgeStyle === "block-mono" || badgeStyle === "text-mono";
}

export function abbreviateModel(model: string | undefined): string {
  if (!model) return "—";
  if (model.includes("opus")) return "opus";
  if (model.includes("sonnet")) return "sonnet";
  if (model.includes("haiku")) return "haiku";
  if (model.length <= 12) return model;
  return model.slice(0, 11);
}

function cwdToProjectName(cwd: string): string {
  const home = process.env.HOME ?? "";
  const short = cwd.startsWith(home) ? cwd.slice(home.length + 1) : cwd;
  const parts = short.split("/");
  return parts[parts.length - 1] || short;
}

/** Strip ANSI escape codes to get visible character count */
function visibleLength(str: string): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
  return str.replace(/\x1b\[\d*(;\d+)*m/g, "").length;
}

/** Pad string to fixed visible width (ANSI-aware) */
function padVisible(str: string, width: number): string {
  const visible = visibleLength(str);
  return visible >= width ? str : str + " ".repeat(width - visible);
}

/** Right-align a string to fixed width (for numbers like CPU, MEM) */
function padVisibleRight(str: string, width: number): string {
  const visible = visibleLength(str);
  return visible >= width ? str : " ".repeat(width - visible) + str;
}

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatElapsedCompactTable(epochSec: number, nowSec = Date.now() / 1000): string {
  const sec = Math.floor(nowSec - epochSec);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

const BACKGROUND_DETAIL_CHARS = 60;

/**
 * One line describing a Claude background job, shown under its session row:
 * `bg 2d812f02 · done · quiet 3d · close candidate · <what it last did>`.
 */
export function formatBackgroundJobLine(
  job: BackgroundJobInfo,
  nowSec = Date.now() / 1000,
): string {
  const parts = [`bg ${job.jobId}`, job.state];
  if (job.quietSince !== undefined) {
    parts.push(`quiet ${formatElapsedCompactTable(job.quietSince, nowSec)}`);
  }
  if (job.pending > 0) {
    const kinds = job.pendingKinds?.length ? ` (${job.pendingKinds.join(", ")})` : "";
    parts.push(`${job.pending} pending${kinds}`);
  }
  if (job.staleCandidate) parts.push("close candidate");
  if (job.detail) {
    const detail = [...job.detail];
    parts.push(
      detail.length > BACKGROUND_DETAIL_CHARS
        ? `${detail.slice(0, BACKGROUND_DETAIL_CHARS - 1).join("")}…`
        : job.detail,
    );
  }
  return parts.join(" · ");
}

/** Agent name with distinct color */
function agentLabel(name: string): string {
  const label = name === "Claude Code" ? "Claude" : name;
  if (monoMode) return chalk.bold.white(label);
  switch (name) {
    case "Claude Code":
      return chalk.hex("#D97706")("Claude"); // amber/orange
    case "Codex":
      return chalk.hex("#10B981")("Codex"); // emerald/green
    case "Gemini":
      return chalk.hex("#3B82F6")("Gemini"); // blue
    default:
      return chalk.white(name);
  }
}

/** Status icon/color */
function statusLabel(status: AgentSession["status"]): string {
  if (monoMode) {
    switch (status) {
      case "Active":
        return chalk.white("[Active]   ");
      case "Idle":
        return chalk.gray("[Idle]     ");
      case "Stalled":
        return chalk.dim("[Stalled]  ");
      case "Unmatched":
        return chalk.dim("[Unmatched]");
      case "Dead":
        return chalk.dim("[Dead]     ");
    }
  }
  switch (status) {
    case "Active":
      return chalk.green("[Active]   ");
    case "Idle":
      return chalk.yellow("[Idle]     ");
    case "Stalled":
      return chalk.red("[Stalled]  ");
    case "Unmatched":
      return chalk.magenta("[Unmatched]");
    case "Dead":
      return chalk.gray("[Dead]     ");
  }
}

function displayStatusLabel(status: AgentSession["status"], phase?: SessionPhase): string {
  if (monoMode) {
    if (phase === "permission") return chalk.bold.white("[Allow]   ");
    if (phase === "tool") return chalk.white("[Tool]    ");
    if (phase === "thinking") return chalk.white("[Think]   ");
    return statusLabel(status);
  }
  if (phase === "permission") return chalk.red("[Allow]   ");
  if (phase === "tool") return chalk.green("[Tool]    ");
  if (phase === "thinking") return chalk.magenta("[Think]   ");
  return statusLabel(status);
}

/** Phase emoji */
function phaseIcon(phase?: SessionPhase): string {
  switch (phase) {
    case "thinking":
      return " 🤔";
    case "tool":
      return " 🔧";
    case "permission":
      return " ⏳";
    case "done":
      return " ✅";
    default:
      return "";
  }
}

function runtimeLabel(source?: AgentSession["runtimeSource"]): string {
  switch (source) {
    case "cli":
      return chalk.dim(" [cli]");
    case "vscode":
      return chalk.dim(" [vscode]");
    default:
      return "";
  }
}

/** Format token usage as a compact string */
function formatTokenUsage(t?: TokenUsage, model?: string): string {
  if (!t) return "";
  const parts = [`in:${formatTokens(t.inputTokens)}`, `out:${formatTokens(t.outputTokens)}`];
  if (t.cacheReadTokens > 0) parts.push(`cache:${formatTokens(t.cacheReadTokens)}`);
  const modelStr = model ? chalk.dim(` [${model}]`) : "";
  return chalk.cyan(`  tokens(${parts.join(" ")})`) + modelStr;
}

/** Print system info line */
function printSystemLine(sys: SystemInfo): void {
  let line = `System: CPU ${sys.cpuPercent}% | MEM ${sys.memoryUsedGb}/${sys.memoryTotalGb}GB`;
  if (sys.batteryPercent !== undefined) {
    const plug = sys.batteryCharging ? "+" : "";
    line += ` | Battery ${sys.batteryPercent}%${plug}`;
  }
  console.log(line);
}

/** Print agent status as formatted text */
export async function printStatus(agents: AgentSession[]): Promise<void> {
  const sys = await getSystemInfo();
  printSystemLine(sys);
  console.log();

  const { running, matched: alive, unmatched, dead } = partitionSessions(agents);

  if (alive.length === 0 && unmatched.length === 0 && dead.length === 0) {
    console.log("No AI agent sessions detected.");
    return;
  }

  if (running.length > 0) {
    const closeCandidates = alive.filter((a) => a.background?.staleCandidate).length;
    const candidates = closeCandidates > 0 ? `, ${closeCandidates} close candidate` : "";
    console.log(
      `AI Sessions (${running.length} running, ${unmatched.length} unmatched${candidates}):\n`,
    );
  }
  if (alive.length > 0) {
    // Column widths — fixed-width columns first, variable-width last
    const W = {
      status: 10,
      agent: 7,
      model: 12,
      pid: 6,
      cpu: 6,
      mem: 7,
      last: 6,
      tokens: 10,
      project: 22,
      branch: 16,
    };

    // Table header
    const cols = [
      "Status".padEnd(W.status),
      "Agent".padEnd(W.agent),
      "Model".padEnd(W.model),
      "PID".padEnd(W.pid),
      "CPU".padEnd(W.cpu),
      "MEM".padEnd(W.mem),
      "Last".padEnd(W.last),
      "Tokens".padEnd(W.tokens),
      "Project".padEnd(W.project),
      "Branch",
    ];
    console.log(`  ${chalk.dim(cols.join(" "))}`);
    console.log(chalk.dim(`  ${"─".repeat(cols.join(" ").length)}`));

    for (const a of alive) {
      // Fixed-width status: colorize label only, pad with plain spaces after
      const statusWord =
        a.phase === "permission"
          ? "Allow"
          : a.phase === "thinking"
            ? "Think"
            : a.phase === "tool"
              ? "Tool"
              : a.status;
      const statusLabel2 = `[${statusWord}]`;
      const coloredLabel =
        statusWord === "Active"
          ? chalk.green(statusLabel2)
          : statusWord === "Idle"
            ? chalk.yellow(statusLabel2)
            : statusWord === "Stalled"
              ? chalk.red(statusLabel2)
              : statusWord === "Allow"
                ? chalk.red(statusLabel2)
                : statusWord === "Think"
                  ? chalk.magenta(statusLabel2)
                  : statusWord === "Tool"
                    ? chalk.green(statusLabel2)
                    : chalk.white(statusLabel2);
      const rawStatus = coloredLabel + " ".repeat(Math.max(0, W.status - statusLabel2.length));
      const agentStr = a.agentName === "Claude Code" ? "Claude" : a.agentName;
      const modelStr = abbreviateModel(a.model);
      const cpu = a.resourceUsageAvailable === false ? "?" : `${a.cpuPercent}%`;
      const mem = a.resourceUsageAvailable === false ? "?" : `${a.memoryMb.toFixed(0)}MB`;
      const last = a.lastResponseAt
        ? formatElapsedCompactTable(a.lastResponseAt)
        : a.lastActivityAt
          ? formatElapsedCompactTable(a.lastActivityAt)
          : "—";
      const tokens = a.tokenUsage ? `out:${formatTokensCompact(a.tokenUsage.outputTokens)}` : "";
      const project = cwdToProjectName(a.cwd).slice(0, W.project - 1);
      const branchStr = (a.branch ?? "—").slice(0, W.branch - 1);

      const line = [
        rawStatus,
        padVisible(agentStr, W.agent),
        chalk.dim(modelStr.padEnd(W.model)),
        String(a.pid).padEnd(W.pid),
        padVisibleRight(cpu, W.cpu),
        padVisibleRight(mem, W.mem),
        chalk.dim(last.padStart(W.last)),
        chalk.dim(tokens.padEnd(W.tokens)),
        project.padEnd(W.project),
        chalk.dim(branchStr),
      ].join(" ");
      console.log(`  ${line}`);

      if (a.background) {
        const bgLine = `${" ".repeat(W.status)} ${formatBackgroundJobLine(a.background)}`;
        console.log(
          a.background.staleCandidate ? chalk.yellow(`  ${bgLine}`) : chalk.dim(`  ${bgLine}`),
        );
      }

      if (a.workers && a.workers.length > 0) {
        for (const w of a.workers) {
          const wLine = [
            " ".repeat(W.status),
            "└─".padEnd(W.agent),
            " ".repeat(W.model),
            String(w.pid).padEnd(W.pid),
            padVisibleRight(w.resourceUsageAvailable === false ? "?" : `${w.cpuPercent}%`, W.cpu),
            padVisibleRight(
              w.resourceUsageAvailable === false ? "?" : `${w.memoryMb.toFixed(0)}MB`,
              W.mem,
            ),
          ].join(" ");
          console.log(chalk.dim(`  ${wLine}`));
        }
      }
    }
  }

  if (unmatched.length > 0) {
    console.log(
      chalk.magenta(
        `\nUnmatched CLI Sessions (${unmatched.length}) — session metadata not yet bound:`,
      ),
    );
    for (const a of unmatched) {
      const agent = agentLabel(a.agentName);
      console.log(
        `  ${chalk.magenta("[Unmatched]")}  ${agent}  PID:${a.pid}  MEM:${a.resourceUsageAvailable === false ? "?" : `${a.memoryMb.toFixed(0)}MB`}${runtimeLabel(a.runtimeSource)}  ${chalk.dim(shortenPath(a.cwd))}`,
      );
    }
  }

  if (dead.length > 0) {
    console.log(`\nDead Sessions (${dead.length}):`);
    for (const a of dead) {
      const path = shortenPath(a.cwd);
      const started = formatElapsed(a.startedAt);
      const tokens = formatTokenUsage(a.tokenUsage, a.model);
      const agent = agentLabel(a.agentName);
      console.log(
        `  ${chalk.gray("[Dead]")}    ${agent}  PID:${String(a.pid).padEnd(6)} ${path}  started ${started}${tokens}`,
      );
    }
  }
}

/** Print agent status as JSON */
export async function printStatusJson(
  agents: AgentSession[],
  snapshot?: { health: string; ageMs: number },
): Promise<void> {
  const sys = await getSystemInfo();
  console.log(JSON.stringify({ system: sys, agents, ...(snapshot ? { snapshot } : {}) }, null, 2));
}

export function printCleanPlan(agents: AgentSession[], kill: boolean): void {
  if (agents.length === 0) {
    console.log("No unmatched CLIs.");
    return;
  }

  console.log(
    kill
      ? `Sending SIGTERM to ${agents.length} unmatched CLI(s):`
      : `Unmatched CLIs (${agents.length}) — these may be live sessions; terminate one with --kill --pid <pid>:`,
  );

  for (const agent of agents) {
    const label = agentLabel(agent.agentName);
    console.log(
      `  ${label} PID:${agent.pid}  MEM:${agent.resourceUsageAvailable === false ? "?" : `${agent.memoryMb.toFixed(0)}MB`}${runtimeLabel(agent.runtimeSource)}  ${shortenPath(agent.cwd)}`,
    );
  }
}

export function printCleanJson(
  agents: AgentSession[],
  executed: boolean,
  signal = "SIGTERM",
): void {
  console.log(
    JSON.stringify(
      {
        executed,
        signal,
        count: agents.length,
        targets: agents.map((agent) => ({
          agentName: agent.agentName,
          pid: agent.pid,
          cwd: agent.cwd,
          runtimeSource: agent.runtimeSource,
          memoryMb: agent.memoryMb,
          resourceUsageAvailable: agent.resourceUsageAvailable,
        })),
      },
      null,
      2,
    ),
  );
}

function attentionKindLabel(kind: ReturnType<typeof buildAttentionItems>[number]["kind"]): string {
  switch (kind) {
    case "unmatched":
      return "⚠ Orphan";
    case "permission":
      return "⏳ Allow Waiting";
    case "stalled":
      return "⚠ Stalled";
    case "thinking":
      return "🤔 Thinking";
    case "tool":
      return "🔧 Tool";
    case "active":
      return "• Recent";
  }
}

function attentionLine(item: ReturnType<typeof buildAttentionItems>[number]): string {
  const name = item.agentName === "Claude Code" ? "Claude" : item.agentName;
  const path = compactDirLabel(item.cwd);
  const branch = item.branch;
  const branchTag = branch ? chalk.dim(` (${branch})`) : "";
  const runtime = runtimeLabel(item.runtimeSource);
  const time = item.lastResponseAt
    ? `  ${chalk.dim(formatElapsed(item.lastResponseAt))}`
    : item.lastActivityAt
      ? `  ${chalk.dim(formatElapsed(item.lastActivityAt))}`
      : "";

  if (item.kind === "unmatched") {
    return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  PID:${item.pid}${time}`;
  }
  if (item.kind === "permission") {
    return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  allow pending  PID:${item.pid}${time}`;
  }
  if (item.kind === "stalled") {
    return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  stalled  PID:${item.pid}${time}`;
  }
  if (item.kind === "thinking") {
    return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  thinking  PID:${item.pid}${time}`;
  }
  if (item.kind === "active") {
    return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  active  PID:${item.pid}${time}`;
  }
  return `${name}  ${chalk.dim(path)}${branchTag}${runtime}  tool  PID:${item.pid}${time}`;
}

function jumpAttentionStatusLabel(
  item: ReturnType<typeof buildJumpAttentionItems>[number],
): string {
  if (item.kind === "permission") return chalk.red("[Allow]   ");
  if (item.kind === "thinking") return chalk.green("[Thinking]");
  if (item.kind === "tool") return chalk.cyan("[Tool]    ");
  return chalk.blue("[Active]  ");
}

function jumpAttentionPhaseIcon(item: ReturnType<typeof buildJumpAttentionItems>[number]): string {
  if (item.kind === "permission") return " ⏳";
  if (item.kind === "thinking") return " 🤔";
  if (item.kind === "tool") return " 🔧";
  return " •";
}

function jumpAttentionLine(item: ReturnType<typeof buildJumpAttentionItems>[number]): string {
  const name = item.agentName === "Claude Code" ? "Claude" : item.agentName;
  const path = compactDirLabel(item.cwd);
  const branch = item.branch;
  const branchTag = branch ? chalk.dim(` (${branch})`) : "";
  const runtime = runtimeLabel(item.runtimeSource);
  const started = item.startedAt ? chalk.dim(` started ${formatElapsed(item.startedAt)}`) : "";
  const activity = item.lastResponseAt
    ? chalk.dim(`  last response ${formatElapsed(item.lastResponseAt)}`)
    : item.lastActivityAt
      ? chalk.dim(`  last activity ${formatElapsed(item.lastActivityAt)}`)
      : "";
  const stats =
    item.resourceUsageAvailable === false
      ? "CPU:? MEM:?"
      : `CPU:${item.cpuPercent ?? 0}% MEM:${item.memoryMb?.toFixed(0) ?? "0"}MB`;
  const status = jumpAttentionStatusLabel(item);
  const icon = jumpAttentionPhaseIcon(item);
  const agent = agentLabel(item.agentName).padEnd(8);

  if (item.kind === "permission") {
    return `  ${status} ${agent} ${chalk.dim(path)}${branchTag}${runtime}${icon}\n             PID:${item.pid}  ${stats}${started}${activity}`;
  }
  if (item.kind === "thinking") {
    return `  ${status} ${agent} ${chalk.dim(path)}${branchTag}${runtime}${icon}\n             PID:${item.pid}  ${stats}${started}${activity}`;
  }
  if (item.kind === "tool") {
    return `  ${status} ${agent} ${chalk.dim(path)}${branchTag}${runtime}${icon}\n             PID:${item.pid}  ${stats}${started}${activity}`;
  }
  return `  ${status} ${agent} ${chalk.dim(path)}${branchTag}${runtime}${icon}\n             PID:${item.pid}  ${stats}${started}${activity}`;
}

function paginateJumpAttentionItems<T>(items: T[], page: number, pageSize = 10): T[] {
  const normalizedPage = Number.isInteger(page) && page > 0 ? page : 1;
  const normalizedSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 10;
  const start = (normalizedPage - 1) * normalizedSize;
  return items.slice(start, start + normalizedSize);
}

export function renderJumpAttentionChooser(
  agents: AgentSession[],
  page = 1,
  pageSize = 10,
): string {
  const items = buildJumpAttentionItems(agents);
  if (items.length === 0) {
    return "No jumpable attention items.";
  }

  const shown = paginateJumpAttentionItems(items, page, pageSize);
  if (shown.length === 0) {
    return "No jumpable attention items.";
  }

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const lines = [
    `Select session to jump to (${items.length}) — ${totalPages > 1 ? `< ${page}/${totalPages} >` : "< 1/1 >"}:`,
  ];

  shown.forEach((item, index) => {
    const [firstLine, ...restLines] = jumpAttentionLine(item).split("\n");
    const displayNumber = index + 1;
    const indexLabel = `${displayNumber})`.padStart(displayNumber === 10 ? 4 : 3);
    lines.push(`${indexLabel} ${firstLine.trimStart()}`);
    for (const line of restLines) {
      lines.push(`    ${line.trimStart()}`);
    }
    if (index < shown.length - 1) {
      lines.push(chalk.dim("    ───────────────────────────────────────────────────────────"));
    }
  });

  return lines.join("\n");
}

export function printAttention(agents: AgentSession[], limit = 12): void {
  const items = buildAttentionItems(agents);
  if (items.length === 0) {
    console.log("No attention items.");
    return;
  }

  const shown = items.slice(0, limit);
  const groups = new Map<string, typeof shown>();
  for (const item of shown) {
    const existing = groups.get(item.kind) ?? [];
    existing.push(item);
    groups.set(item.kind, existing);
  }

  console.log(`Attention (${items.length}):`);
  for (const [kind, grouped] of groups.entries()) {
    console.log(
      `\n${attentionKindLabel(kind as (typeof shown)[number]["kind"])} (${grouped.length}):`,
    );
    grouped.forEach((item, index) => {
      console.log(`  ${index + 1}) ${attentionLine(item)}`);
    });
  }

  if (shown.length < items.length) {
    console.log(`\n${chalk.dim(`+${items.length - shown.length} more`)}`);
  }
}

export function printAttentionJson(agents: AgentSession[], limit = 12): void {
  const items = buildAttentionItems(agents).slice(0, limit);
  console.log(JSON.stringify({ count: items.length, items }, null, 2));
}

export function printAttentionChooser(agents: AgentSession[], limit = 12): void {
  const items = buildAttentionItems(agents).slice(0, limit);
  if (items.length === 0) {
    console.log("No attention items.");
    return;
  }

  console.log("Select attention item:");
  items.forEach((item, index) => {
    console.log(`  ${index + 1}) ${attentionLine(item)}`);
  });
}

export function printJumpAttentionChooser(agents: AgentSession[], limit = 10): void {
  console.log(renderJumpAttentionChooser(agents, 1, limit));
}

export function printJumpResult(result: TmuxJumpResult): void {
  if (!result.found) {
    console.log(chalk.yellow(result.message ?? "No matching tmux pane found."));
    return;
  }
  if (!result.executed) {
    console.log(chalk.yellow(result.message ?? "Matched tmux pane but switch failed."));
    return;
  }

  const target = result.target ? chalk.bold(result.target) : chalk.bold("unknown");
  const match = result.match ? chalk.dim(`(${result.match})`) : "";
  console.log(`Jumped to ${target} ${match}`.trim());
}

export function printJumpJson(result: TmuxJumpResult): void {
  console.log(JSON.stringify(result, null, 2));
}

/**
 * Print compact dock view for tmux side/bottom pane.
 * Prioritizes attention signals over completeness.
 */
export async function printDock(agents: AgentSession[], maxLines = 12): Promise<void> {
  const sys = await getSystemInfo();
  const { running, matched: alive, unmatched } = partitionSessions(agents);
  const waitingCount = alive.filter((a) => a.phase === "permission").length;
  const stalledCount = alive.filter((a) => a.status === "Stalled").length;

  const alerts: string[] = [];
  if (waitingCount > 0) alerts.push(chalk.red(`!${waitingCount} waiting`));
  if (stalledCount > 0) alerts.push(chalk.yellow(`${stalledCount} stalled`));
  if (unmatched.length > 0) alerts.push(chalk.magenta(`${unmatched.length} unmatched`));
  const alertStr = alerts.length > 0 ? `  ${alerts.join(" ")}` : "";

  console.log(
    `${chalk.bold("AI")} ${running.length} running  CPU:${sys.cpuPercent.toFixed(0)}% MEM:${sys.memoryUsedGb}G${alertStr}`,
  );
  console.log(chalk.dim("─".repeat(36)));

  const prioritized = [...alive].sort((a, b) => {
    const pri = (agent: AgentSession): number => {
      if (agent.phase === "permission") return 0;
      if (agent.status === "Stalled") return 1;
      if (agent.status === "Active") return 2;
      return 3;
    };
    return pri(a) - pri(b);
  });

  const unmatchedLine = unmatched.length > 0 ? 1 : 0;
  const slots = Math.max(maxLines - 2 - unmatchedLine, 0);
  const shown = prioritized.slice(0, slots);

  for (const agent of shown) {
    const coloredAgent = agentLabel(agent.agentName);
    const phase = phaseIcon(agent.phase);
    const lastDir = compactDirLabel(agent.cwd);
    const time = agent.lastResponseAt
      ? formatElapsed(agent.lastResponseAt)
      : agent.lastActivityAt
        ? formatElapsed(agent.lastActivityAt)
        : "";
    const timeStr = time ? chalk.dim(` ${time}`) : "";
    console.log(`${coloredAgent} ${chalk.dim(lastDir)}${phase}${timeStr}`);
  }

  if (shown.length < prioritized.length) {
    console.log(chalk.dim(`  +${prioritized.length - shown.length} more`));
  }

  if (unmatched.length > 0) {
    console.log(chalk.magenta(`! ${unmatched.length} CLI sessions awaiting metadata`));
  }
}

/** Print one-line summary for tmux/terminal status bar */
export function renderUnavailableStatusline(format: StatuslineFormat = "compact"): string {
  if (format === "wezterm-pills") {
    return "focus\tmarmonitor unavailable\t#bac2de\t#313244";
  }
  return "marmonitor unavailable";
}

/** Print one-line summary for tmux/terminal status bar */
export async function renderStatusline(
  agents: AgentSession[],
  format: StatuslineFormat = "compact",
  attentionLimit = 5,
  width?: number,
  badgeStyle: BadgeStyle = "basic",
  hasJumpAnchor = false,
  activeAgentPid?: number,
  statuslineLabel: StatuslineLabelMode = "auto",
): Promise<string> {
  const { running, matched: alive, unmatched } = partitionSessions(agents);

  if (running.length === 0) {
    return format === "wezterm-pills" ? renderUnavailableStatusline(format) : "AI:0";
  }

  const sys = await getSystemInfo();
  const waitingCount = alive.filter((a) => a.phase === "permission").length;
  const stalledCount = alive.filter((a) => a.status === "Stalled").length;
  const activeCount = alive.filter((a) => a.status === "Active").length;
  const highCpuCount = alive.filter((a) => a.cpuPercent >= 10).length;
  const thinkingCount = alive.filter((a) => a.phase === "thinking").length;
  const toolCount = alive.filter((a) => a.phase === "tool").length;
  const claudeCount = running.filter((a) => a.agentName === "Claude Code").length;
  const codexCount = running.filter((a) => a.agentName === "Codex").length;
  const geminiCount = running.filter((a) => a.agentName === "Gemini").length;
  const snapshot = {
    aliveCount: running.length,
    waitingCount,
    riskCount: 0,
    stalledCount,
    unmatchedCount: unmatched.length,
    activeCount,
    highCpuCount,
    thinkingCount,
    toolCount,
    claudeCount,
    codexCount,
    geminiCount,
    cpuPercent: sys.cpuPercent,
    memoryUsedGb: sys.memoryUsedGb,
  };

  if (format === "tmux-badges") {
    const pathMaxLength = resolveStatuslineDetailLayout(width, attentionLimit).pathMaxLength;
    const paths = running.map((agent) => compactStatuslineDirLabel(agent.cwd, pathMaxLength));
    const needsLocations =
      statuslineLabel === "tmux" ||
      (statuslineLabel === "auto" && new Set(paths).size < paths.length);
    const focusText = buildTmuxAttentionPills(
      buildJumpAttentionItems(agents),
      attentionLimit,
      width,
      badgeStyle,
      activeAgentPid,
      {
        mode: statuslineLabel,
        collisionItems: running,
        tmuxTargets: needsLocations ? await resolveAgentTmuxTargets(running) : undefined,
      },
    );
    return buildTmuxBadgeBar(snapshot, focusText, badgeStyle, hasJumpAnchor);
  }

  if (format === "wezterm-pills") {
    const focusText = buildAttentionFocusText(buildAttentionItems(agents), attentionLimit, width);
    return serializeWeztermPills(snapshot, focusText);
  }

  return buildStatuslineSummary(snapshot, format);
}

/** Print one-line summary for tmux/terminal status bar */
export async function printStatusline(
  agents: AgentSession[],
  format: StatuslineFormat = "compact",
  attentionLimit = 5,
  width?: number,
): Promise<void> {
  console.log(await renderStatusline(agents, format, attentionLimit, width));
}
