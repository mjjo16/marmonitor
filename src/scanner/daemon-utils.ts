/**
 * Daemon utility functions for PID management and snapshot I/O.
 * Used by both the daemon loop and CLI commands.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeDaemonPid(pidPath: string, pid: number): Promise<void> {
  await mkdir(dirname(pidPath), { recursive: true });
  await writeFile(pidPath, String(pid), "utf-8");
}

export async function readDaemonPid(pidPath: string): Promise<number | undefined> {
  try {
    const content = await readFile(pidPath, "utf-8");
    const pid = Number.parseInt(content.trim(), 10);
    return Number.isNaN(pid) ? undefined : pid;
  } catch {
    return undefined;
  }
}

export async function isDaemonRunning(pidPath: string): Promise<boolean> {
  const pid = await readDaemonPid(pidPath);
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0); // signal 0 = check if process exists
    return true;
  } catch {
    // process doesn't exist — stale PID file
    await unlink(pidPath).catch(() => {});
    return false;
  }
}

export async function writeDaemonSnapshot(snapshotPath: string, data: unknown[]): Promise<void> {
  const temporaryPath = `${snapshotPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(snapshotPath), { recursive: true });
    await writeFile(temporaryPath, JSON.stringify(data), {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporaryPath, snapshotPath);
  } catch {
    // snapshot write failures must never crash the daemon
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

export type SnapshotReadResult =
  | { health: "fresh" | "stale"; agents: unknown[]; ageMs: number }
  | { health: "missing" | "unreadable" | "invalid" };

/** Read data and age from the same file generation, including during atomic replacement.
 * Stale data is diagnostic evidence; callers must explicitly require fresh data for actions. */
export async function readDaemonSnapshotResult(
  snapshotPath: string,
  ttlMs: number,
): Promise<SnapshotReadResult> {
  try {
    const file = await open(snapshotPath, "r");
    try {
      const [fileStat, raw] = await Promise.all([file.stat(), file.readFile("utf-8")]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { health: "invalid" };
      }
      if (!Array.isArray(parsed)) return { health: "invalid" };
      const ageMs = Math.max(0, Date.now() - fileStat.mtimeMs);
      return { health: ageMs > ttlMs ? "stale" : "fresh", agents: parsed, ageMs };
    } finally {
      await file.close();
    }
  } catch (error) {
    return {
      health: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
    };
  }
}

/** Compatibility helper for consumers that accept only fresh data. */
export async function readDaemonSnapshot(snapshotPath: string, ttlMs: number): Promise<unknown[]> {
  const result = await readDaemonSnapshotResult(snapshotPath, ttlMs);
  return result.health === "fresh" ? result.agents : [];
}
