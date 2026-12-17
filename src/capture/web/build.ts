import { spawn, spawnSync } from "node:child_process";
import { access, cp, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { WebConfig } from "../../config/explore-config.js";
import { CiError, environmentSecrets, redactSecrets } from "../../shared/ci-errors.js";
import { baseEnvironment } from "../common.js";
import { isWithin } from "../fs-safety.js";
import { killProcessGroup, startCommandWebServer, startStaticWebServer } from "./server.js";

export type ResolvedWebFramework =
  | "static-html"
  | "nextjs"
  | "expo-web"
  | "vite"
  | "react-router"
  | "custom";

export type DetectedWebApp = {
  framework: ResolvedWebFramework;
  buildCommand?: string;
  startCommand?: string;
  staticDir?: string;
  spaFallback: boolean;
  nextStaticExport?: boolean;
};

export type PreparedWebApp = {
  detected: DetectedWebApp;
  origin: string;
  port: number;
  dispose: () => Promise<void>;
};

type PackageJson = {
  name?: unknown;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
};

const MAX_BUILD_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_BUILD_TIMEOUT_MS = 10 * 60_000;
const IGNORED_SCAN_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", ".expo"]);
const SAFE_EXTRA_ENV_KEYS = [
  "NODE_OPTIONS",
  "NVM_DIR",
  "VOLTA_HOME",
  "FNM_DIR",
  "HOMEBREW_PREFIX",
  "XDG_CACHE_HOME",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readPackageJson(projectDir: string): Promise<PackageJson | undefined> {
  const pkgPath = join(projectDir, "package.json");
  if (!(await fileExists(pkgPath))) return undefined;
  let raw: string;
  try {
    raw = await readFile(pkgPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PackageJson)
      : undefined;
  } catch (error) {
    throw new CiError({
      code: "WEB_PACKAGE_JSON_INVALID",
      stage: "preflight",
      message: "package.json could not be parsed as valid JSON.",
      nextAction: "Fix the JSON syntax error in package.json and rerun Explore.",
      cause: error,
    });
  }
}

function allDependencies(pkg: PackageJson | undefined): Set<string> {
  const deps = new Set<string>();
  for (const map of [pkg?.dependencies, pkg?.devDependencies]) {
    if (!map || typeof map !== "object") continue;
    for (const key of Object.keys(map)) deps.add(key);
  }
  return deps;
}

function hasScript(pkg: PackageJson | undefined, name: string): boolean {
  return typeof pkg?.scripts?.[name] === "string" && pkg.scripts[name].trim().length > 0;
}

async function hasNextStaticExport(projectDir: string): Promise<boolean> {
  for (const name of ["next.config.ts", "next.config.mjs", "next.config.js", "next.config.cjs"]) {
    const configPath = join(projectDir, name);
    if (!(await fileExists(configPath))) continue;
    const content = await readFile(configPath, "utf8").catch(() => "");
    if (/output\s*:\s*["']export["']/.test(content)) return true;
  }
  return false;
}

async function hasViteConfig(projectDir: string): Promise<boolean> {
  for (const name of ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs", "vite.config.cjs"]) {
    if (await fileExists(join(projectDir, name))) return true;
  }
  return false;
}

async function countHtmlPages(rootDir: string, limit = 2, depth = 0): Promise<number> {
  if (depth > 3) return 0;
  let count = 0;
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      count += await countHtmlPages(join(rootDir, entry.name), limit - count, depth + 1);
      if (count >= limit) return count;
    } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      count += 1;
      if (count >= limit) return count;
    }
  }
  return count;
}

async function resolveLocalBin(projectDir: string, name: string): Promise<string | undefined> {
  const binPath = join(projectDir, "node_modules", ".bin", name);
  return (await fileExists(binPath)) ? `./node_modules/.bin/${name}` : undefined;
}

/**
 * Construct a credential-stripped child process environment for web build/start commands.
 * Removes CI, Expo, GitHub, and AI provider secrets while allowing explicit safe `web.env` overrides.
 */
export function webAppEnvironment(
  environment: NodeJS.ProcessEnv,
  webEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const result = baseEnvironment(environment);
  for (const key of SAFE_EXTRA_ENV_KEYS) {
    if (environment[key] !== undefined) result[key] = environment[key];
  }
  result.CI = "true";
  result.NODE_ENV = "production";
  result.NEXT_TELEMETRY_DISABLED = "1";
  result.EXPO_NO_TELEMETRY = "1";
  result.EXPO_NO_DOCTOR = "1";
  if (webEnv) {
    for (const [key, value] of Object.entries(webEnv)) {
      if (/(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)/i.test(key)) continue;
      result[key] = value;
    }
  }
  return result;
}

function inferFrameworkFromPackage(pkg: PackageJson | undefined, hasVite: boolean): ResolvedWebFramework {
  const deps = allDependencies(pkg);
  if (deps.has("next")) return "nextjs";
  if (deps.has("expo") || deps.has("expo-router")) return "expo-web";
  if (deps.has("react-router") || deps.has("react-router-dom")) return "react-router";
  if (deps.has("vite") || hasVite || deps.has("react-scripts") || deps.has("webpack")) return "vite";
  return pkg ? "custom" : "static-html";
}

/**
 * Inspect `project` and optional `config` to determine how to build and serve the web app.
 */
export async function detectWebFramework(project: string, config?: WebConfig): Promise<DetectedWebApp> {
  const projectDir = await realpath(resolve(project));
  const pkg = await readPackageJson(projectDir);
  const deps = allDependencies(pkg);
  const viteConfig = await hasViteConfig(projectDir);

  // Explicit static directory override (without a custom start command).
  if (config?.staticDir !== undefined && config.start === undefined) {
    const framework: ResolvedWebFramework =
      config.framework && config.framework !== "auto"
        ? config.framework
        : inferFrameworkFromPackage(pkg, viteConfig);
    return {
      framework,
      ...(config.build !== undefined ? { buildCommand: config.build } : {}),
      staticDir: config.staticDir,
      spaFallback: framework !== "static-html",
    };
  }

  // Explicit start command override.
  if (config?.start !== undefined) {
    const framework: ResolvedWebFramework =
      config.framework && config.framework !== "auto"
        ? config.framework
        : inferFrameworkFromPackage(pkg, viteConfig);
    return {
      framework,
      ...(config.build !== undefined ? { buildCommand: config.build } : {}),
      startCommand: config.start,
      spaFallback: false,
    };
  }

  const nextBin = await resolveLocalBin(projectDir, "next");
  const expoBin = await resolveLocalBin(projectDir, "expo");
  const requested = config?.framework ?? "auto";

  const buildNext = async (): Promise<DetectedWebApp> => {
    const isStatic = await hasNextStaticExport(projectDir);
    const bin = nextBin ?? "npx next";
    const buildCommand = config?.build ?? `${bin} build`;
    if (isStatic) {
      return {
        framework: "nextjs",
        buildCommand,
        staticDir: "out",
        spaFallback: false,
        nextStaticExport: true,
      };
    }
    return {
      framework: "nextjs",
      buildCommand,
      startCommand: `${bin} start -H 127.0.0.1 -p $PORT`,
      spaFallback: false,
      nextStaticExport: false,
    };
  };

  const buildExpoWeb = (): DetectedWebApp => {
    const defaultBuild = expoBin
      ? `${expoBin} export --platform web --output-dir dist`
      : hasScript(pkg, "build")
        ? "npm run build"
        : "npx expo export --platform web --output-dir dist";
    return {
      framework: "expo-web",
      buildCommand: config?.build ?? defaultBuild,
      staticDir: "dist",
      spaFallback: true,
    };
  };

  const buildStaticHtml = async (): Promise<DetectedWebApp> => {
    const hasRootIndex = await fileExists(join(projectDir, "index.html"));
    const hasPublicIndex = await fileExists(join(projectDir, "public", "index.html"));
    const staticDir = !hasRootIndex && hasPublicIndex ? "public" : ".";
    const scanRoot = staticDir === "." ? projectDir : join(projectDir, staticDir);
    const htmlCount = await countHtmlPages(scanRoot, 2);
    return {
      framework: "static-html",
      ...(config?.build !== undefined ? { buildCommand: config.build } : {}),
      staticDir,
      spaFallback: htmlCount <= 1,
    };
  };

  const buildViteLike = (framework: "vite" | "react-router"): DetectedWebApp => ({
    framework,
    buildCommand: config?.build ?? "npm run build",
    staticDir: "dist",
    spaFallback: true,
  });

  if (requested === "static-html") return await buildStaticHtml();
  if (requested === "nextjs") return await buildNext();
  if (requested === "expo-web") return buildExpoWeb();
  if (requested === "vite" || requested === "react-router") return buildViteLike(requested);
  if (requested === "custom") {
    return {
      framework: "custom",
      ...(config?.build !== undefined ? { buildCommand: config.build } : {}),
      staticDir: "dist",
      spaFallback: true,
    };
  }

  // Auto-detect order:
  // 1. Next.js
  if (deps.has("next")) return await buildNext();
  // 2. Expo Web
  if (deps.has("expo") || deps.has("expo-router")) return buildExpoWeb();
  // 3. Plain Static HTML/CSS/JS (no package.json, or package.json without bundler deps and root/public index.html exists)
  const hasBundler =
    deps.has("vite")
    || viteConfig
    || deps.has("react-scripts")
    || deps.has("webpack");
  const hasRootIndex = await fileExists(join(projectDir, "index.html"));
  const hasPublicIndex = await fileExists(join(projectDir, "public", "index.html"));
  if (!pkg || (!hasBundler && (hasRootIndex || hasPublicIndex))) {
    return await buildStaticHtml();
  }
  // 4. Vite / React / React Router / React Navigation web / generic build script
  if (hasBundler || hasScript(pkg, "build")) {
    const framework: "vite" | "react-router" =
      deps.has("react-router") || deps.has("react-router-dom") ? "react-router" : "vite";
    return buildViteLike(framework);
  }

  throw new CiError({
    code: "WEB_FRAMEWORK_UNSUPPORTED",
    stage: "preflight",
    message: "Could not detect how to build or serve this web application.",
    nextAction: "Configure web.staticDir, or web.build and web.start, in .expo-explore/config.yaml and rerun Explore.",
  });
}

async function runBuildCommand(options: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  secrets: readonly string[];
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const child = process.platform === "win32"
    ? spawn(options.command, { cwd: options.cwd, env: options.env, shell: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("/bin/sh", ["-c", options.command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

  let output = "";
  const append = (chunk: Buffer | string) => {
    const combined = output + String(chunk);
    output = combined.length > MAX_BUILD_OUTPUT_BYTES ? combined.slice(-MAX_BUILD_OUTPUT_BYTES) : combined;
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killProcessGroup(child);
  }, timeoutMs);
  timer.unref();

  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolveDone) => {
      child.once("error", (error) => resolveDone({ code: null, signal: null, error }));
      child.once("close", (code, signal) => resolveDone({ code, signal }));
    });
    if (result.error) {
      throw new CiError({
        code: "WEB_BUILD_FAILED",
        stage: "capture",
        message: `Web build command failed to start: ${redactSecrets(result.error.message, options.secrets)}`,
        nextAction: "Verify web.build in .expo-explore/config.yaml and ensure required tools are installed.",
        cause: result.error,
      });
    }
    if (timedOut) {
      throw new CiError({
        code: "WEB_BUILD_TIMEOUT",
        stage: "capture",
        message: `Web build exceeded the ${Math.round(timeoutMs / 1000)} s timeout.`,
        nextAction: "Optimize web.build or pre-build assets before capture.",
      });
    }
    if (result.code !== 0) {
      const tail = redactSecrets(output.trim().split("\n").slice(-40).join("\n"), options.secrets);
      throw new CiError({
        code: "WEB_BUILD_FAILED",
        stage: "capture",
        message: `Web build exited with status ${result.code ?? "null"}.${tail ? `\n${tail}` : ""}`,
        nextAction: "Fix the web build error above and rerun Explore.",
        details: { exitCode: result.code, signal: result.signal },
      });
    }
  } finally {
    clearTimeout(timer);
    await killProcessGroup(child);
  }
}

async function resolveStaticRoot(projectDir: string, detected: DetectedWebApp, explicitStaticDir?: string): Promise<string> {
  const realProject = await realpath(projectDir);
  if (explicitStaticDir !== undefined) {
    const target = resolve(realProject, explicitStaticDir);
    if (!isWithin(realProject, target)) {
      throw new CiError({
        code: "WEB_STATIC_DIR_INVALID",
        stage: "preflight",
        message: `web.staticDir must stay within the project directory: ${explicitStaticDir}`,
        nextAction: "Set web.staticDir to a repository-relative directory inside the project.",
      });
    }
    if (!(await isDirectory(target))) {
      throw new CiError({
        code: "WEB_STATIC_DIR_MISSING",
        stage: "capture",
        message: `Configured web.staticDir does not exist after build: ${explicitStaticDir}`,
        nextAction: "Ensure web.build produces files in web.staticDir or update web.staticDir in .expo-explore/config.yaml.",
      });
    }
    const realTarget = await realpath(target);
    if (!isWithin(realProject, realTarget)) {
      throw new CiError({
        code: "WEB_STATIC_DIR_INVALID",
        stage: "preflight",
        message: `web.staticDir resolves outside the project directory via symlink: ${explicitStaticDir}`,
        nextAction: "Point web.staticDir at a real directory inside the project.",
      });
    }
    return realTarget;
  }

  const candidates = detected.staticDir
    ? [detected.staticDir, "dist", "build", "out", "public"]
    : ["dist", "build", "out", "public"];
  for (const relativeDir of [...new Set(candidates)]) {
    const target = resolve(realProject, relativeDir);
    if (!(await isDirectory(target))) continue;
    const realTarget = await realpath(target);
    if (!isWithin(realProject, realTarget)) {
      throw new CiError({
        code: "WEB_STATIC_DIR_INVALID",
        stage: "preflight",
        message: `Static directory "${relativeDir}" resolves outside the project directory via symlink.`,
        nextAction: "Keep static web output directories inside the project checkout.",
      });
    }
    return realTarget;
  }
  throw new CiError({
    code: "WEB_STATIC_DIR_MISSING",
    stage: "capture",
    message: "Web build completed, but no static output directory (dist, build, out, or public) was found.",
    nextAction: "Set web.staticDir (or web.start) in .expo-explore/config.yaml to tell Explore where the built site lives.",
  });
}

function cloneDirectoryFast(source: string, destination: string): boolean {
  const args = process.platform === "darwin" ? ["-cR", source, destination]
    : process.platform === "linux" ? ["--reflink=auto", "-a", source, destination]
    : undefined;
  if (!args) return false;
  const result = spawnSync("cp", args, { stdio: "ignore", timeout: 60_000 });
  return result.status === 0;
}

async function resolveWorkspaceRoot(projectDir: string): Promise<string> {
  const gitRoot = spawnSync("git", ["-C", projectDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 10_000 });
  if (gitRoot.status === 0 && gitRoot.stdout.trim()) {
    const realGitRoot = await realpath(gitRoot.stdout.trim()).catch(() => undefined);
    if (realGitRoot && isWithin(realGitRoot, projectDir)) return realGitRoot;
  }
  let current = projectDir;
  let found = projectDir;
  for (let depth = 0; depth < 6; depth += 1) {
    if (await fileExists(join(current, "pnpm-workspace.yaml")) || await fileExists(join(current, "node_modules"))) {
      found = current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return found;
}

/**
 * Copy the project (or monorepo workspace root when `projectDir` sits in a subdirectory) into an isolated
 * staging directory inside `workDir` (excluding `.git`) so build tools such as Next.js (`next-env.d.ts`, `.next/`),
 * Vite (`dist/`), and Expo Web (`.expo/`, `dist/`) never mutate the reviewed Git checkout while preserving
 * monorepo workspace symlinks and pnpm `.pnpm` store links.
 */
async function stageProjectForBuild(projectDir: string, workDir: string): Promise<string> {
  const workspaceRoot = await resolveWorkspaceRoot(projectDir);
  const stagedRoot = resolve(workDir, "workspace");
  await mkdir(stagedRoot, { recursive: true });
  const entries = await readdir(workspaceRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const src = join(workspaceRoot, entry.name);
    const dest = join(stagedRoot, entry.name);
    const info = await lstat(src);
    if (entry.name === "node_modules") {
      const realModules = await realpath(src);
      if (!cloneDirectoryFast(realModules, dest)) {
        await cp(realModules, dest, { recursive: true, verbatimSymlinks: true });
      }
      continue;
    }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if (!cloneDirectoryFast(src, dest)) {
        await cp(src, dest, { recursive: true, verbatimSymlinks: true });
      }
    } else if (info.isFile()) {
      await cp(src, dest);
    }
  }
  const relProject = relative(workspaceRoot, projectDir);
  const stagedProject = relProject ? resolve(stagedRoot, relProject) : stagedRoot;
  // Also preserve a project-local symlinked `node_modules` (e.g. fixture test caches) if workspace root had none.
  const localModules = join(projectDir, "node_modules");
  const stagedLocalModules = join(stagedProject, "node_modules");
  if (await fileExists(localModules) && !(await fileExists(stagedLocalModules))) {
    const realLocal = await realpath(localModules);
    if (!cloneDirectoryFast(realLocal, stagedLocalModules)) {
      await cp(realLocal, stagedLocalModules, { recursive: true, verbatimSymlinks: true });
    }
  }
  return stagedProject;
}

/**
 * Build (if needed) and start the web application ONCE on 127.0.0.1 loopback.
 * Caller must invoke `prepared.dispose()` when capture completes or fails.
 */
export async function prepareWebApp(options: {
  project: string;
  web?: WebConfig;
  environment: NodeJS.ProcessEnv;
  workDir: string;
}): Promise<PreparedWebApp> {
  const projectDir = await realpath(resolve(options.project));
  const detected = await detectWebFramework(projectDir, options.web);
  const secrets = environmentSecrets(options.environment);
  const env = webAppEnvironment(options.environment, options.web?.env);

  const buildCommand = detected.buildCommand;
  // Stage in workDir whenever a build or start command runs so the Git checkout stays 100% clean.
  const runDir = (buildCommand || detected.startCommand)
    ? await stageProjectForBuild(projectDir, options.workDir)
    : projectDir;

  if (buildCommand) {
    await runBuildCommand({ command: buildCommand, cwd: runDir, env, secrets });
  }

  if (detected.startCommand) {
    const server = await startCommandWebServer({
      command: detected.startCommand,
      cwd: runDir,
      env,
      ...(options.web?.readyPath !== undefined ? { readyPath: options.web.readyPath } : {}),
      secrets,
    });
    return {
      detected,
      origin: server.origin,
      port: server.port,
      dispose: server.close,
    };
  }

  const staticRoot = await resolveStaticRoot(runDir, detected, options.web?.staticDir);
  const server = await startStaticWebServer({
    root: staticRoot,
    spaFallback: detected.spaFallback,
  });
  return {
    detected,
    origin: server.origin,
    port: server.port,
    dispose: server.close,
  };
}
