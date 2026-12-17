import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// The Node test shards run on fresh runners without the Viewer job's browser cache.
if (process.env.GITHUB_ACTIONS === "true") {
  const packageFile = createRequire(import.meta.url).resolve("playwright-core/package.json");
  execFileSync(process.execPath, [join(dirname(packageFile), "cli.js"), "install", "--only-shell", "chromium"], {
    stdio: "inherit",
  });
}
