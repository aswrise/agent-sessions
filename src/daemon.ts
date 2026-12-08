import { chmodSync, closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { userDataDirectory } from "./paths.ts";

export interface DaemonRpcRequest {
  argv: string[];
  cwd: string;
  env: {
    CLAUDE_CODE_SESSION_ID?: string;
    ANTIGRAVITY_CONVERSATION_ID?: string;
  };
  stamp: string;
}

export interface DaemonRpcResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  recycle?: boolean;
}

const IDLE_MS = 15_000;
const STALE_LOCK_MS = 5_000;
const START_WAIT_MS = 2_000;
const MAX_UNIX_SOCKET_PATH = 96;

export function binaryStamp(version: string): string {
  if (!import.meta.url.includes("/$bunfs/")) return `dev:${version}`;
  try {
    const st = statSync(process.execPath);
    return `${version}:${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return version;
  }
}

export function daemonSocketPath(home: string): string {
  return join(userDataDirectory(home), "d.sock");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postRpc(socketPath: string, req: DaemonRpcRequest): Promise<DaemonRpcResponse | null> {
  try {
    const res = await fetch("http://localhost/rpc", {
      unix: socketPath,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!res.ok) return null;
    return (await res.json()) as DaemonRpcResponse;
  } catch {
    return null;
  }
}

async function probeHealth(socketPath: string, stamp: string): Promise<boolean> {
  try {
    const res = await fetch("http://localhost/health", { unix: socketPath });
    if (!res.ok) return false;
    const body = (await res.json()) as { stamp?: string };
    return body.stamp === stamp;
  } catch {
    return false;
  }
}

function tryAcquireLock(lockPath: string): number | null {
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    return openSync(lockPath, "wx");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") return null;
    try {
      const st = statSync(lockPath);
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        rmSync(lockPath, { force: true });
        return openSync(lockPath, "wx");
      }
    } catch {}
    return null;
  }
}

function spawnDaemonProcess(socketPath: string, stamp: string): void {
  const isCompiled = import.meta.url.includes("/$bunfs/");
  const cmd = isCompiled
    ? [process.execPath, "_daemon", "--socket", socketPath, "--stamp", stamp]
    : [process.execPath, "run", fileURLToPath(new URL("./cli.ts", import.meta.url)), "_daemon", "--socket", socketPath, "--stamp", stamp];
  const child = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    env: { ...process.env, SESSIONS_NO_DAEMON: "1" },
  });
  child.unref();
}

/**
 * Sends a CLI query to the resident Unix-socket daemon (auto-starting it once under a lockfile).
 * Returns null when the daemon is disabled, unsupported, or unreachable so the caller falls back in-process.
 */
export async function runViaDaemon(home: string, req: DaemonRpcRequest): Promise<DaemonRpcResponse | null> {
  if (process.platform === "win32") return null;
  if (process.env.SESSIONS_NO_DAEMON === "1") return null;
  if (!import.meta.url.includes("/$bunfs/") && process.env.SESSIONS_DAEMON !== "1") return null;

  const socketPath = daemonSocketPath(home);
  if (socketPath.length > MAX_UNIX_SOCKET_PATH) return null;

  const first = await postRpc(socketPath, req);
  if (first && !first.recycle) return first;

  const lockPath = join(dirname(socketPath), "d.lock");
  const lockFd = tryAcquireLock(lockPath);
  if (lockFd !== null) {
    try {
      // Double-check after acquiring lock in case a peer just finished starting it.
      if (!(await probeHealth(socketPath, req.stamp))) {
        rmSync(socketPath, { force: true });
        spawnDaemonProcess(socketPath, req.stamp);
        const deadline = Date.now() + START_WAIT_MS;
        while (Date.now() < deadline) {
          if (await probeHealth(socketPath, req.stamp)) break;
          await sleep(20);
        }
      }
    } finally {
      try { closeSync(lockFd); } catch {}
      rmSync(lockPath, { force: true });
    }
    const res = await postRpc(socketPath, req);
    return res && !res.recycle ? res : null;
  }

  // Another client holds the startup lock: poll until the daemon is ready.
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(30);
    const res = await postRpc(socketPath, req);
    if (res && !res.recycle) return res;
  }
  return null;
}

export async function serveCliDaemon(options: {
  socketPath: string;
  stamp: string;
  execute: (req: DaemonRpcRequest) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  onAfterRequest?: () => void;
  onShutdown: () => void;
}): Promise<void> {
  mkdirSync(dirname(options.socketPath), { recursive: true });
  rmSync(options.socketPath, { force: true });

  let inFlight = 0;
  let shuttingDown = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    try { server.stop(true); } catch {}
    try { options.onShutdown(); } catch {}
    rmSync(options.socketPath, { force: true });
    process.exit(0);
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (inFlight === 0) shutdown();
    }, IDLE_MS);
  };

  const server = Bun.serve({
    unix: options.socketPath,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        armIdle();
        return Response.json({ ok: true, stamp: options.stamp });
      }
      if (url.pathname === "/rpc" && request.method === "POST") {
        let payload: DaemonRpcRequest;
        try {
          payload = (await request.json()) as DaemonRpcRequest;
        } catch {
          return Response.json({ exitCode: 1, stdout: "", stderr: "invalid rpc payload" }, { status: 400 });
        }
        if (payload.stamp !== options.stamp) {
          setTimeout(() => { if (inFlight === 0) shutdown(); }, 10);
          return Response.json({ exitCode: 0, stdout: "", stderr: "", recycle: true } satisfies DaemonRpcResponse);
        }

        inFlight++;
        if (idleTimer) clearTimeout(idleTimer);
        const task = queue.then(async () => {
          try {
            return await options.execute(payload);
          } catch (error) {
            return { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : "操作失败" };
          } finally {
            try { options.onAfterRequest?.(); } catch {}
            Bun.gc(true);
          }
        });
        queue = task.catch(() => {});
        try {
          const result = await task;
          return Response.json(result satisfies DaemonRpcResponse);
        } finally {
          inFlight--;
          if (inFlight === 0) armIdle();
        }
      }
      return new Response("not found", { status: 404 });
    },
  });

  try { chmodSync(options.socketPath, 0o600); } catch {}
  armIdle();

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise(() => {});
}
