import { setTimeout as delay } from "node:timers/promises";
import type { PublicReview } from "../contracts/capture.js";
import { CiError } from "../shared/ci-errors.js";
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/**
 * Publish or remove a bundled static Explore site on a repository's GitHub Pages branch (`gh-pages` by default)
 * using an isolated temporary Git directory so the caller's working tree and refs are never modified.
 */
export const DEFAULT_PAGES_BRANCH = "gh-pages";
export const DEFAULT_PAGES_PATH_PREFIX = "explore";

/** Only the trusted resolve job and GitHub runner provide publication coordinates. */
export function assertPagesRun(reviews: PublicReview[], slug: string, env: NodeJS.ProcessEnv): void {
  for (const review of reviews) {
    const pr = review.pullRequest;
    if (pr.origin === "compare" || pr.origin === "local" || pr.repository !== env.GITHUB_REPOSITORY
      || pr.repositoryId !== env.GITHUB_REPOSITORY_ID || String(pr.number) !== env.PR_NUMBER || slug !== `pr-${env.PR_NUMBER}`
      || pr.head.sha !== env.EXPLORE_HEAD_SHA || pr.base.sha !== env.EXPLORE_BASE_SHA
      || review.runId !== env.GITHUB_RUN_ID || review.runAttempt !== env.GITHUB_RUN_ATTEMPT) {
      throw new CiError({ code: "REPORT_RUN_MISMATCH", stage: "publication",
        message: "Web report does not match the resolved pull request, repository, revisions or workflow attempt.",
        nextAction: "Rerun the complete web review for the current pull request." });
    }
  }
}

/** Automatic-token pushes do not trigger Pages. Request a build and wait for this exact revision in build history. */
export async function buildPagesRevision(repository: string, commit: string, token: string,
  transport: typeof fetch = fetch, wait: (ms: number) => Promise<void> = delay): Promise<void> {
  const builds = `https://api.github.com/repos/${repository}/pages/builds`;
  const request = async <T>(method: "POST" | "GET", url = builds): Promise<T> => {
    const response = await transport(url, {
      method, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub Pages build request failed (${response.status}). Check the Pages branch source and pages: write permission.`);
    return response.json() as Promise<T>;
  };
  await request("POST");
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt) await wait(5000);
    const history = await request<Array<{ commit?: string; status?: string }> | { commit?: string; status?: string }>("GET", `${builds}?per_page=30`);
    const records = Array.isArray(history) ? history : [history];
    const build = records.find(entry => entry?.commit === commit);
    if (!build) continue;
    if (build.status === "built") return;
    if (build.status === "errored") throw new Error(`GitHub Pages failed to build ${commit}.`);
  }
  throw new Error(`GitHub Pages did not confirm deployment of ${commit}. Check the configured Pages source branch.`);
}

const BOT_NAME = "Expo Explore";
const BOT_EMAIL = "explore@localhost";

const REPO_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER_DNS_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type GitHubPagesPublishOptions = {
  repositoryDir: string;
  siteDirectory: string;
  repository: string;
  branch?: string;
  pathPrefix?: string;
  slug: string;
  token?: string;
  dryRun?: boolean;
  push?: boolean;
};

export type GitHubPagesPublishResult = {
  url: string;
  branch: string;
  path: string;
  commit: string;
};

export type GitHubPagesRemoveOptions = {
  repositoryDir: string;
  branch?: string;
  pathPrefix?: string;
  slug: string;
  token?: string;
  push?: boolean;
};

function parseRepository(repository: string): { owner: string; repo: string } {
  if (typeof repository !== "string" || CONTROL_CHARS.test(repository)) {
    throw new Error("repository must be owner/name without control characters");
  }
  const parts = repository.split("/");
  if (parts.length !== 2) throw new Error("repository must be owner/name");
  const [owner, repo] = parts as [string, string];
  if (
    !OWNER_DNS_LABEL.test(owner)
    || !REPO_SEGMENT.test(repo)
    || repo === "."
    || repo === ".."
  ) {
    throw new Error("repository must be a valid GitHub owner/name");
  }
  return { owner, repo };
}

function parsePathPrefix(pathPrefix: string): string[] {
  if (typeof pathPrefix !== "string" || CONTROL_CHARS.test(pathPrefix)) {
    throw new Error("pathPrefix must not contain control characters");
  }
  if (pathPrefix === "") return [];
  if (pathPrefix.startsWith("/") || pathPrefix.endsWith("/") || pathPrefix.includes("\\") || pathPrefix.includes("..")) {
    throw new Error("pathPrefix must be a safe relative path without leading/trailing slashes or traversal");
  }
  const segments = pathPrefix.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !SAFE_SEGMENT.test(segment)) {
      throw new Error(`pathPrefix contains an invalid segment: "${segment}"`);
    }
  }
  return segments;
}

function validateSlug(slug: string): string {
  if (typeof slug !== "string" || CONTROL_CHARS.test(slug) || !SAFE_SLUG.test(slug) || slug === "." || slug === ".." || slug.includes("..")) {
    throw new Error("slug must contain only safe URL characters without path traversal");
  }
  return slug;
}

function validateBranch(branch: string): string {
  if (
    typeof branch !== "string"
    || CONTROL_CHARS.test(branch)
    || !SAFE_BRANCH.test(branch)
    || /^(main|master)$/i.test(branch)
    || branch.includes("..")
    || branch.includes("//")
    || branch.includes("@{")
    || branch.endsWith(".")
    || branch.endsWith("/")
    || branch.endsWith(".lock")
  ) {
    throw new Error(`Invalid GitHub Pages branch name: "${branch}"`);
  }
  return branch;
}

/**
 * Compute the published GitHub Pages URL for `<repository>` at `<pathPrefix>/<slug>/`.
 * User/org sites (`<owner>/<owner>.github.io`) serve directly from `https://<owner>.github.io/<pathPrefix>/<slug>/`.
 */
export function githubPagesBaseUrl(repository: string, pathPrefix: string, slug: string): string {
  const { owner, repo } = parseRepository(repository);
  const prefixSegments = parsePathPrefix(pathPrefix);
  const cleanSlug = validateSlug(slug);
  const hostOwner = owner.toLowerCase();
  const isUserSite = repo.toLowerCase() === `${hostOwner}.github.io`;
  const pathParts = [...(isUserSite ? [] : [repo]), ...prefixSegments, cleanSlug].map(encodeURIComponent);
  return `https://${hostOwner}.github.io/${pathParts.join("/")}/`;
}

function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("***");
  }
  return out;
}

function authConfigEnv(remoteUrl: string, token: string | undefined): { env: NodeJS.ProcessEnv; secrets: string[] } {
  if (!token) return { env: {}, secrets: [] };
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const secrets = [token, basic];
  if (!/^https?:\/\//i.test(remoteUrl)) return { env: {}, secrets };
  // Pass auth header via Git config environment variables instead of argv so ps/proc cannot inspect the token.
  return {
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    },
    secrets,
  };
}

function runGit(
  cwd: string,
  args: readonly string[],
  options: { allowFailure?: boolean; secrets?: readonly (string | undefined)[]; env?: NodeJS.ProcessEnv } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...options.env,
    },
  });
  const status = result.status ?? (result.error ? 1 : 0);
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? (result.error ? String(result.error.message) : "");
  if (status !== 0 && !options.allowFailure) {
    const secrets = options.secrets ?? [];
    const safeArgs = redact(args.join(" "), secrets);
    const detail = redact(`${stderr}\n${stdout}`.trim(), secrets);
    throw new Error(`git ${safeArgs} failed (exit ${status})${detail ? `: ${detail}` : ""}`);
  }
  return { status, stdout, stderr };
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && rel !== ".." && !rel.startsWith(sep);
}

/** Recursively copy `sourceDir` into `destDir`, refusing any symlink that escapes `realSiteRoot`. */
async function copySiteSafely(realSiteRoot: string, sourceDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = (await readdir(sourceDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const srcPath = join(sourceDir, entry.name);
    const dstPath = join(destDir, entry.name);
    const info = await lstat(srcPath);
    if (info.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(srcPath);
      } catch {
        throw new Error(`Site directory contains a broken symlink: ${relative(realSiteRoot, srcPath)}`);
      }
      if (!isInside(realSiteRoot, realTarget)) {
        throw new Error(`Site directory contains a symlink escaping siteDirectory: ${relative(realSiteRoot, srcPath)}`);
      }
      const targetInfo = await stat(realTarget);
      if (targetInfo.isDirectory()) {
        await copySiteSafely(realSiteRoot, realTarget, dstPath);
      } else if (targetInfo.isFile()) {
        await copyFile(realTarget, dstPath);
      } else {
        throw new Error(`Site directory contains unsupported symlink target: ${relative(realSiteRoot, srcPath)}`);
      }
      continue;
    }
    if (info.isDirectory()) {
      await copySiteSafely(realSiteRoot, srcPath, dstPath);
    } else if (info.isFile()) {
      await copyFile(srcPath, dstPath);
    } else {
      throw new Error(`Site directory contains non-regular file: ${relative(realSiteRoot, srcPath)}`);
    }
  }
}

function botEnv(): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: BOT_NAME,
    GIT_AUTHOR_EMAIL: BOT_EMAIL,
    GIT_COMMITTER_NAME: BOT_NAME,
    GIT_COMMITTER_EMAIL: BOT_EMAIL,
  };
}

async function preparePagesWorkdir(
  repositoryDir: string,
  branch: string,
  token: string | undefined,
  dryRun = false,
): Promise<{ workDir: string; remoteUrl: string; authEnv: NodeJS.ProcessEnv; secrets: string[]; remoteExists: boolean }> {
  const currentBranch = runGit(repositoryDir, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true }).stdout.trim();
  if (currentBranch && currentBranch === branch) {
    throw new Error(`Refusing to publish GitHub Pages onto the repository's active branch "${branch}"`);
  }
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "explore-gh-pages-")));
  if (dryRun) {
    try {
      runGit(workDir, ["init", "-q"]);
      runGit(workDir, ["checkout", "-q", "--orphan", branch]);
      return { workDir, remoteUrl: "", authEnv: {}, secrets: [], remoteExists: false };
    } catch (error) {
      await rm(workDir, { recursive: true, force: true });
      throw error;
    }
  }
  const originLookup = runGit(repositoryDir, ["remote", "get-url", "origin"], { allowFailure: true });
  const remoteUrl = originLookup.stdout.trim();
  if (originLookup.status !== 0 || !remoteUrl) {
    await rm(workDir, { recursive: true, force: true });
    throw new Error(`Git repository at ${repositoryDir} does not have an "origin" remote`);
  }
  const { env: authEnv, secrets } = authConfigEnv(remoteUrl, token);
  try {
    runGit(workDir, ["init", "-q"], { secrets });
    runGit(workDir, ["remote", "add", "origin", remoteUrl], { secrets });
    const lsRemote = runGit(workDir, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], { secrets, env: authEnv });
    const remoteExists = lsRemote.stdout.trim().length > 0;
    if (remoteExists) {
      runGit(workDir, ["fetch", "--depth=1", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], { secrets, env: authEnv });
      runGit(workDir, ["checkout", "-q", "-B", branch, `refs/remotes/origin/${branch}`], { secrets });
    } else {
      runGit(workDir, ["checkout", "-q", "--orphan", branch], { secrets });
    }
    return { workDir, remoteUrl, authEnv, secrets, remoteExists };
  } catch (error) {
    await rm(workDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Publish a bundled static Explore site directory to `<pathPrefix>/<slug>/` on `<branch>` (default `gh-pages`).
 * Never modifies the caller's checkout or embeds credentials in remote URLs, argv, or logs.
 */
export async function publishToGitHubPages(options: GitHubPagesPublishOptions): Promise<GitHubPagesPublishResult> {
  const branch = validateBranch(options.branch ?? DEFAULT_PAGES_BRANCH);
  const pathPrefix = options.pathPrefix ?? DEFAULT_PAGES_PATH_PREFIX;
  const prefixSegments = parsePathPrefix(pathPrefix);
  const slug = validateSlug(options.slug);
  const url = githubPagesBaseUrl(options.repository, pathPrefix, slug);
  const targetRelPath = [...prefixSegments, slug].join("/");

  const siteInfo = await lstat(resolve(options.siteDirectory));
  if (siteInfo.isSymbolicLink() || !siteInfo.isDirectory()) {
    throw new Error(`siteDirectory must be a regular directory: ${options.siteDirectory}`);
  }
  const realSiteRoot = await realpath(resolve(options.siteDirectory));
  const repoDir = resolve(options.repositoryDir);

  const { workDir, authEnv, secrets } = await preparePagesWorkdir(repoDir, branch, options.token, Boolean(options.dryRun));
  try {
    const applyAndCommit = async (): Promise<string> => {
      // Ensure .nojekyll exists at the branch root so GitHub Pages never runs Jekyll.
      const rootNoJekyll = join(workDir, ".nojekyll");
      try {
        await lstat(rootNoJekyll);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") await writeFile(rootNoJekyll, "");
        else throw error;
      }

      const destDir = resolve(workDir, targetRelPath);
      if (!isInside(workDir, destDir)) {
        throw new Error(`Refusing to write outside GitHub Pages workdir: ${targetRelPath}`);
      }
      await rm(destDir, { recursive: true, force: true });
      await copySiteSafely(realSiteRoot, realSiteRoot, destDir);

      runGit(workDir, ["add", "-A", "--", "."], { secrets });
      const hasHead = runGit(workDir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true, secrets }).status === 0;
      const diffCheck = runGit(workDir, ["diff", "--cached", "--quiet"], { allowFailure: true, secrets });
      if (!hasHead || diffCheck.status !== 0) {
        runGit(
          workDir,
          ["-c", `user.name=${BOT_NAME}`, "-c", `user.email=${BOT_EMAIL}`, "commit", "-q", "-m", `chore(explore): publish report ${slug}`],
          { secrets, env: botEnv() },
        );
      }
      return runGit(workDir, ["rev-parse", "HEAD"], { secrets }).stdout.trim();
    };

    let commit = await applyAndCommit();

    if (options.push !== false && !options.dryRun) {
      const maxAttempts = 4;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const pushResult = runGit(workDir, ["push", "origin", `HEAD:refs/heads/${branch}`], { allowFailure: true, secrets, env: authEnv });
        if (pushResult.status === 0) break;
        const isNonFastForward = /non-fast-forward|fetch first|rejected/i.test(pushResult.stderr);
        if (!isNonFastForward || attempt === maxAttempts) {
          const detail = redact(`${pushResult.stderr}\n${pushResult.stdout}`.trim(), secrets);
          throw new Error(`git push to ${branch} failed (exit ${pushResult.status})${detail ? `: ${detail}` : ""}`);
        }
        runGit(workDir, ["fetch", "--depth=1", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], { secrets, env: authEnv });
        runGit(workDir, ["reset", "--hard", `refs/remotes/origin/${branch}`], { secrets });
        commit = await applyAndCommit();
      }
    }

    return { url, branch, path: targetRelPath, commit };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Remove a published report directory (`<pathPrefix>/<slug>/`) from `<branch>` (default `gh-pages`).
 * Returns `true` if the directory existed and was removed, or `false` if the branch or directory did not exist.
 */
export async function removeFromGitHubPages(options: GitHubPagesRemoveOptions): Promise<boolean> {
  const branch = validateBranch(options.branch ?? DEFAULT_PAGES_BRANCH);
  const pathPrefix = options.pathPrefix ?? DEFAULT_PAGES_PATH_PREFIX;
  const prefixSegments = parsePathPrefix(pathPrefix);
  const slug = validateSlug(options.slug);
  const targetRelPath = [...prefixSegments, slug].join("/");
  const repoDir = resolve(options.repositoryDir);

  const { workDir, authEnv, secrets, remoteExists } = await preparePagesWorkdir(repoDir, branch, options.token);
  try {
    if (!remoteExists) return false;
    const destDir = resolve(workDir, targetRelPath);
    if (!isInside(workDir, destDir)) {
      throw new Error(`Refusing to remove outside GitHub Pages workdir: ${targetRelPath}`);
    }
    try {
      await lstat(destDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }

    await rm(destDir, { recursive: true, force: true });
    runGit(workDir, ["add", "-A", "--", "."], { secrets });
    const diffCheck = runGit(workDir, ["diff", "--cached", "--quiet"], { allowFailure: true, secrets });
    if (diffCheck.status === 0) return false;

    runGit(
      workDir,
      ["-c", `user.name=${BOT_NAME}`, "-c", `user.email=${BOT_EMAIL}`, "commit", "-q", "-m", `chore(explore): remove report ${slug}`],
      { secrets, env: botEnv() },
    );

    if (options.push !== false) {
      runGit(workDir, ["push", "origin", `HEAD:refs/heads/${branch}`], { secrets, env: authEnv });
    }
    return true;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
