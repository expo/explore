import { spawn, type ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CiError, redactSecrets } from "../../shared/ci-errors.js";
import { isWithin } from "../fs-safety.js";

export type RunningWebServer = {
  origin: string;
  port: number;
  close: () => Promise<void>;
};

export type StaticWebServerOptions = {
  root: string;
  spaFallback?: boolean;
  port?: number;
};

export type CommandWebServerOptions = {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  readyPath?: string;
  timeoutMs?: number;
  secrets?: readonly string[];
};

const LOOPBACK_HOST = "127.0.0.1";
const MAX_OUTPUT_BYTES = 16 * 1024;
const READY_POLL_MS = 200;
const READY_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_READY_TIMEOUT_MS = 60_000;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

/** Reserve an ephemeral free loopback port on 127.0.0.1. */
export async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.unref();
    server.once("error", rejectPort);
    server.listen(0, LOOPBACK_HOST, () => {
      const address = server.address() as AddressInfo | null;
      if (!address || typeof address.port !== "number") {
        server.close(() => rejectPort(new Error("Could not allocate loopback port")));
        return;
      }
      const { port } = address;
      server.close((closeError) => {
        if (closeError) rejectPort(closeError);
        else resolvePort(port);
      });
    });
  });
}

function appendBounded(buffer: string, chunk: string): string {
  const combined = buffer + chunk;
  return combined.length > MAX_OUTPUT_BYTES ? combined.slice(-MAX_OUTPUT_BYTES) : combined;
}

/** Terminate a detached child process group (SIGTERM with SIGKILL fallback). */
export async function killProcessGroup(child: ChildProcess, graceMs = 3_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;

  const exited = new Promise<void>((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
      return;
    }
    child.once("close", () => resolveExit());
    child.once("exit", () => resolveExit());
  });

  const sendSignal = (signal: NodeJS.Signals): void => {
    try {
      if (process.platform !== "win32") process.kill(-pid, signal);
      else child.kill(signal);
    } catch {
      try { child.kill(signal); } catch { /* process already exited */ }
    }
  };

  sendSignal("SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    delay(graceMs).then(() => true),
  ]);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    sendSignal("SIGKILL");
    await Promise.race([exited, delay(2_000)]);
  }
}

type SafePathOutcome =
  | { ok: true; decodedPathname: string }
  | { ok: false; status: 400 | 403 };

function validateRequestPathname(rawUrl: string): SafePathOutcome {
  const pathPart = rawUrl.split(/[?#]/, 1)[0] ?? "/";
  if (!pathPart.startsWith("/")) return { ok: false, status: 400 };
  if (pathPart.includes("\\") || /%5c/i.test(pathPart) || pathPart.includes("\0") || /%00/i.test(pathPart)) {
    return { ok: false, status: 403 };
  }
  const rawSegments = pathPart.split("/");
  if (rawSegments.some((segment) => segment === "..")) return { ok: false, status: 403 };
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathPart);
  } catch {
    return { ok: false, status: 400 };
  }
  if (decodedPathname.includes("\0") || decodedPathname.includes("\\")) {
    return { ok: false, status: 403 };
  }
  if (decodedPathname.split("/").some((segment) => segment === "..")) {
    return { ok: false, status: 403 };
  }
  return { ok: true, decodedPathname };
}

async function resolveContainedFile(rootDir: string, candidate: string): Promise<{ path: string; size: number } | "forbidden" | "not-found"> {
  if (!isWithin(rootDir, candidate)) return "forbidden";
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "not-found";
    return "forbidden";
  }
  if (!isWithin(rootDir, realCandidate)) return "forbidden";
  const info = await lstat(realCandidate).catch(() => undefined);
  if (!info?.isFile()) return "not-found";
  return { path: realCandidate, size: info.size };
}

/**
 * Start a built-in loopback static HTTP server bound exclusively to 127.0.0.1.
 * Enforces strict path traversal and symlink containment inside `options.root`.
 */
export async function startStaticWebServer(options: StaticWebServerOptions): Promise<RunningWebServer> {
  const rootDir = await realpath(resolve(options.root)).catch((error) => {
    throw new CiError({
      code: "WEB_STATIC_DIR_MISSING",
      stage: "capture",
      message: `Static web root does not exist: ${options.root}`,
      nextAction: "Verify web.staticDir or ensure the web build produced its output directory before capture.",
      cause: error,
    });
  });
  const rootStat = await stat(rootDir).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    throw new CiError({
      code: "WEB_STATIC_DIR_INVALID",
      stage: "capture",
      message: `Static web root is not a directory: ${options.root}`,
      nextAction: "Point web.staticDir to the directory containing the built HTML and assets.",
    });
  }

  const spaFallback = options.spaFallback ?? false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" }).end("Method Not Allowed");
      return;
    }
    const parsed = validateRequestPathname(req.url ?? "/");
    if (!parsed.ok) {
      res.writeHead(parsed.status, { "content-type": "text/plain; charset=utf-8" })
        .end(parsed.status === 403 ? "Forbidden" : "Bad Request");
      return;
    }

    const relativeRequest = parsed.decodedPathname.replace(/^\/+/, "");
    const candidate = resolve(rootDir, relativeRequest);
    if (!isWithin(rootDir, candidate)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forbidden");
      return;
    }

    let resolved: { path: string; size: number } | "forbidden" | "not-found" = "not-found";
    const candidateInfo = await stat(candidate).catch(() => undefined);
    if (candidateInfo?.isDirectory()) {
      // Ensure the directory itself does not escape root via a symlink.
      const realDir = await realpath(candidate).catch(() => undefined);
      if (!realDir || !isWithin(rootDir, realDir)) {
        resolved = "forbidden";
      } else {
        resolved = await resolveContainedFile(rootDir, join(realDir, "index.html"));
      }
    } else if (candidateInfo?.isFile()) {
      resolved = await resolveContainedFile(rootDir, candidate);
    }

    if (resolved === "not-found" && !extname(parsed.decodedPathname)) {
      resolved = await resolveContainedFile(rootDir, `${candidate}.html`);
    }
    if (resolved === "not-found" && spaFallback && !extname(parsed.decodedPathname)) {
      resolved = await resolveContainedFile(rootDir, join(rootDir, "index.html"));
    }

    if (resolved === "forbidden") {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forbidden");
      return;
    }
    if (resolved === "not-found") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not Found");
      return;
    }

    const mimeType = MIME_TYPES[extname(resolved.path).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": mimeType,
      "content-length": String(resolved.size),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(resolved.path);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal Server Error");
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  };

  const server = createHttpServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal Server Error");
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? 0, LOOPBACK_HOST, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== "number") {
    server.close();
    throw new Error("Static web server failed to bind a loopback port");
  }

  let closed = false;
  return {
    origin: `http://${LOOPBACK_HOST}:${address.port}`,
    port: address.port,
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

/**
 * Start a web server command on an ephemeral loopback port (`PORT` & `HOST=127.0.0.1`),
 * poll `readyPath` until HTTP < 500, and tear down the whole process group on `close()`.
 */
export async function startCommandWebServer(options: CommandWebServerOptions): Promise<RunningWebServer> {
  const port = await allocateLoopbackPort();
  const origin = `http://${LOOPBACK_HOST}:${port}`;
  const readyPath = options.readyPath?.startsWith("/") ? options.readyPath : `/${options.readyPath ?? ""}`;
  const readyUrl = new URL(readyPath, origin).href;
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const secrets = options.secrets ?? [];

  const childEnv: NodeJS.ProcessEnv = {
    ...options.env,
    PORT: String(port),
    HOST: LOOPBACK_HOST,
    HOSTNAME: LOOPBACK_HOST,
  };

  const child = process.platform === "win32"
    ? spawn(options.command, { cwd: options.cwd, env: childEnv, shell: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("/bin/sh", ["-c", options.command], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

  let output = "";
  let spawnError: Error | undefined;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    output = appendBounded(output, String(chunk));
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    output = appendBounded(output, String(chunk));
  });
  child.once("error", (error) => {
    spawnError = error;
  });

  const formatTail = () => redactSecrets(output.trim().split("\n").slice(-30).join("\n"), secrets);

  const deadline = Date.now() + timeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnError) {
      await killProcessGroup(child);
      throw new CiError({
        code: "WEB_SERVER_START_FAILED",
        stage: "capture",
        message: `Failed to spawn web server command: ${redactSecrets(spawnError.message, secrets)}`,
        nextAction: "Check web.start in .expo-explore/config.yaml and ensure the command is installed and executable.",
        cause: spawnError,
      });
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = formatTail();
      throw new CiError({
        code: "WEB_SERVER_EXITED",
        stage: "capture",
        message: `Web server exited before becoming ready (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}).${tail ? `\n${tail}` : ""}`,
        nextAction: "Verify that web.start listens on 127.0.0.1:$PORT and responds with HTTP < 500 on web.readyPath.",
        details: { exitCode: child.exitCode, signal: child.signalCode, readyPath },
      });
    }
    try {
      const response = await fetch(readyUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(READY_REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 500) {
        ready = true;
        break;
      }
    } catch {
      // Server still booting; continue polling until deadline.
    }
    await delay(READY_POLL_MS);
  }

  if (!ready) {
    await killProcessGroup(child);
    const tail = formatTail();
    throw new CiError({
      code: "WEB_SERVER_TIMEOUT",
      stage: "capture",
      message: `Web server did not respond on ${readyPath} within ${Math.round(timeoutMs / 1000)} s.${tail ? `\n${tail}` : ""}`,
      nextAction: "Ensure web.start binds to 127.0.0.1:$PORT and that web.readyPath returns HTTP < 500.",
      retryable: true,
      details: { timeoutMs, readyPath },
    });
  }

  let closed = false;
  return {
    origin,
    port,
    close: async () => {
      if (closed) return;
      closed = true;
      await killProcessGroup(child);
    },
  };
}
