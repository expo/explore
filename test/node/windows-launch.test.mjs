// Launch commands Explore hands to child_process must run the same way on Windows, macOS, and Linux (#85, #86).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { defaultRunner, runAgentControllerCommand } from "../../dist/capture/controller.js";
import { agentDeviceLauncher, controllerDirectory } from "../../dist/shared/controller-cache.js";
import { easCliPath } from "../../dist/shared/package-paths.js";

// What a controller call keeps of the caller's environment; Windows' Node also needs SystemRoot to start.
const narrowed = () => ({ PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) });

test("the EAS CLI path is the installed eas-cli entry, and Node runs it directly", async t => {
  const path = easCliPath();
  assert.ok(path.endsWith(join("eas-cli", "bin", "run")) && existsSync(path), path);
  // A fresh update-check record keeps oclif's version check off the network.
  const cache = await mkdtemp(join(tmpdir(), "explore-eas-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  await writeFile(join(cache, "version"), JSON.stringify({ latest: "0.0.0" }));
  const { version } = JSON.parse(await readFile(join(path, "..", "..", "package.json"), "utf8"));
  const run = spawnSync(process.execPath, [path, "--version"], { encoding: "utf8", env: { ...process.env, EAS_CACHE_DIR: cache } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`^eas-cli/${version.replaceAll(".", "\\.")} `));
});

// Arguments a shell would split, expand, or redirect, and paths Windows writes with spaces and backslashes.
const ARGS = ["snapshot", "--json", "two words", "", "a&b|c", "<in>out", "100%", "%PATH%", "!bang!", "^caret", 'say "hi"', "it's",
  "$HOME", "`tick`", "(paren);semi", `C:${sep}Program Files${sep}`, "--", "-h"];

test("the agent-device command reaches the cached release with every argument and the cache and mirror, from both runners", async t => {
  const root = await mkdtemp(join(tmpdir(), "explore windows launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = { EXPLORE_CONTROLLER_CACHE: join(root, "cache"), EXPLORE_NPM_REGISTRY: "https://npm.example.com/a&b" };
  const directory = controllerDirectory("agent-device", environment);
  await mkdir(join(directory, "bin"), { recursive: true });
  await writeFile(join(directory, "bin", "agent-device.mjs"),
    "console.log(JSON.stringify({ args: process.argv.slice(2), cache: process.env.EXPLORE_CONTROLLER_CACHE, registry: process.env.EXPLORE_NPM_REGISTRY }));\n");
  await writeFile(join(directory, ".explore-controller.json"), "{}\n");
  const request = { command: agentDeviceLauncher(environment), args: ARGS, cwd: root, environment: narrowed() };
  const expected = { args: ARGS, cache: environment.EXPLORE_CONTROLLER_CACHE, registry: environment.EXPLORE_NPM_REGISTRY };
  assert.deepEqual(JSON.parse(defaultRunner(request).stdout), expected);
  assert.deepEqual(JSON.parse((await runAgentControllerCommand(request, AbortSignal.timeout(30_000))).stdout), expected);
});
