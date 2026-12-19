/** A native executable, or a Node entry point with fixed arguments and environment for the child. */
export type ToolCommand = string | { entry: string; args?: string[]; environment?: NodeJS.ProcessEnv };

export function toolPath(command: ToolCommand): string {
  return typeof command === "string" ? command : command.entry;
}

/** Expand only at the process boundary so controller diagnostics still see the original subcommand. */
export function toolInvocation(command: ToolCommand, args: string[], environment: NodeJS.ProcessEnv) {
  if (typeof command === "string") return { command, args, environment };
  return { command: process.execPath, args: [command.entry, ...(command.args ?? []), ...args],
    environment: command.environment ? { ...environment, ...command.environment } : environment };
}
