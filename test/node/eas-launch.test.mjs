import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { runBinaryExploration, runSessionExploration } from "../../dist/binary/run.js";
import { commandOutcome } from "../../dist/capture/controller.js";
import { easCliPath } from "../../dist/shared/package-paths.js";

async function binary(t) {
  const root = await mkdtemp(join(tmpdir(), "explore eas launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = join(root, "Example.app");
  await mkdir(archive);
  await writeFile(join(archive, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.example.app</string>
<key>DTPlatformName</key><string>iphonesimulator</string>
</dict></plist>`);
  return { archive, output: join(root, "out"), replay: { steps: [{ capture: "Home" }] } };
}

test("a signed-in binary run reaches model preflight using the installed EAS entry", async t => {
  const options = await binary(t);
  const requests = [];
  const runner = request => {
    requests.push([request.command, ...request.args]);
    return { stdout: "example-user\r\n", stderr: "" };
  };
  const stop = new Error("Reached model preflight");
  await assert.rejects(runBinaryExploration({ archive: options.archive, output: options.output, provider: "anthropic", environment: {}, runner,
    createSession: () => ({ preflight: async () => { throw stop; } }) }), error => error === stop);
  assert.deepEqual(requests, [[process.execPath, easCliPath(), "whoami"]]);
});

test("binary preflight and owner lookup run the pinned EAS entry through Node and distinguish login from CLI failure", async t => {
  const options = await binary(t);
  const entry = easCliPath();
  assert.ok(isAbsolute(entry) && entry.endsWith(join("eas-cli", "bin", "run")));
  for (const environment of [{}, { EXPO_TOKEN: "private-value" }]) {
    for (const failure of ["Not logged in", "SyntaxError: private-value", "spawn EFTYPE private-value", "spawn ENOENT private-value", "Network failure private-value"]) {
      const requests = [];
      const runner = request => {
        requests.push(request);
        if (failure.startsWith("spawn")) throw new Error(failure);
        return commandOutcome(request, { status: 1, stdout: failure, stderr: "" });
      };
      await assert.rejects(runBinaryExploration({ ...options, environment, runner }), error => {
        assert.equal(error.code, failure === "Not logged in" ? "EXPO_LOGIN_REQUIRED" : "EAS_WHOAMI_FAILED");
        assert.doesNotMatch(`${error.message} ${JSON.stringify(error)}`, /private-value/);
        return true;
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].command, process.execPath);
      assert.deepEqual(requests[0].args, [entry, "whoami"]);
      assert.equal(requests[0].environment.EXPO_TOKEN, environment.EXPO_TOKEN);
    }
  }
});

test("an attached session reports a failed EAS launch separately from a signed-out account", async () => {
  const environment = { EAS_SIMULATOR_SESSION_ID: "session", AGENT_DEVICE_DAEMON_BASE_URL: "https://daemon.example.com", AGENT_DEVICE_DAEMON_AUTH_TOKEN: "private-value" };
  for (const [message, code] of [["Not logged in", "EXPO_LOGIN_REQUIRED"], ["spawn EFTYPE", "EAS_WHOAMI_FAILED"]]) {
    const requests = [];
    const runner = request => { requests.push(request); throw new Error(message); };
    await assert.rejects(runSessionExploration({ environment, runner, output: "unused" }), { code });
    assert.deepEqual(requests.map(({ command, args }) => [command, ...args]), [[process.execPath, easCliPath(), "whoami"]]);
    assert.equal(requests[0].environment.AGENT_DEVICE_DAEMON_AUTH_TOKEN, undefined);
  }
});

test("a missing EAS entry fails binary preflight before a login check", async t => {
  const options = await binary(t);
  const entry = easCliPath();
  const exists = fs.existsSync;
  const mock = t.mock.method(fs, "existsSync", path => path !== entry && exists(path));
  syncBuiltinESMExports();
  try {
    const runner = t.mock.fn();
    await assert.rejects(runBinaryExploration({ ...options, environment: {}, runner }), { code: "EXPLORE_TOOLS_MISSING" });
    assert.equal(runner.mock.callCount(), 0);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a personal account with an email supplies the project owner for both EAS login methods", async t => {
  const options = await binary(t);
  for (const token of [false, true]) {
    const username = token ? "example-user (authenticated using EXPO_TOKEN)" : "example-user";
    const owners = [];
    const runner = request => {
      if (request.args[1] === "whoami") return { stdout: `${username}\r\nuser@example.com\r\n`, stderr: "" };
      if (request.args[1] === "init") owners.push(JSON.parse(fs.readFileSync(join(request.cwd, "app.json"), "utf8")).expo.owner);
      throw new Error("Stop at project initialization");
    };
    await assert.rejects(runBinaryExploration({ ...options, runner, environment: token ? { EXPO_TOKEN: "fixture" } : {} }),
      { code: "EXPLORE_PROJECT_FAILED" });
    assert.deepEqual(owners, ["example-user"]);
  }
});
