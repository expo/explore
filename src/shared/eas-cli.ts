import { stripVTControlCharacters } from "node:util";
import { CiError } from "./ci-errors.js";

/** Only an explicit signed-out response means login is required. The binary runner throws on a nonzero exit. */
export function easWhoami(run: () => { status?: number | null; stdout: string; stderr: string }, stage: string): string | null {
  const signedOut = (text: string) => /(?:^|: | \| )Not logged in\.?(?:\s*$| \| )/im.test(stripVTControlCharacters(text));
  try {
    const result = run();
    if (result.status === 1 && (signedOut(result.stdout) || signedOut(result.stderr))) return null;
    if ((result.status === undefined || result.status === 0) && result.stdout.trim()) return result.stdout;
  } catch (error) {
    if (error instanceof CiError && error.code === "EXPLORE_TOOLS_MISSING") throw error;
    if (error instanceof Error && signedOut(error.message)) return null;
  }
  throw new CiError({ code: "EAS_WHOAMI_FAILED", stage, message: "The pinned EAS CLI could not complete `eas whoami`.",
    nextAction: "Run `eas whoami` in the same environment. Check your connection and any EXPO_TOKEN in use. If the CLI cannot start, reinstall @expo/explore with optional dependencies." });
}

/** `eas whoami` has no JSON output; its account list is one `• name (Role: …)` line per account. */
export function whoamiAccounts(stdout: string): string[] {
  const lines = stripVTControlCharacters(stdout).trim().split(/\r?\n/);
  const accounts = lines.map(line => /^\s*[•*-]\s+([a-z0-9][a-z0-9_-]*)(?:\s+\(Role: [^)]*\))?\s*$/.exec(line)?.[1]).filter((name): name is string => !!name);
  if (accounts.length) return accounts;
  // With only a personal account, EAS prints the username followed by an optional email.
  if (/^\S+@\S+$/.test(lines.at(-1) ?? "")) lines.pop();
  const single = /^\s*([a-z0-9][a-z0-9_-]*)(?: \(authenticated using EXPO_TOKEN\))?\s*$/.exec(lines.at(-1) ?? "")?.[1];
  return single ? [single] : [];
}
