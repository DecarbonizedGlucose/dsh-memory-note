import type { Context } from "@deepseek-ai/cordis";
import { runCore, type MemoryNoteConfig } from "./func.js";

const COMMAND_SUBCOMMANDS: Record<string, string> = {
  list: "memory-list",
  search: "memory-search",
  history: "memory-history",
  diff: "memory-diff",
  rollback: "memory-rollback",
  delete: "memory-delete",
  "workspace-resolve": "workspace-resolve",
  "workspace-register": "workspace-register",
  "workspace-rebind": "workspace-rebind",
  "workspace-clear": "workspace-clear",
  "workspace-delete": "workspace-delete",
};

export function registerMemoryNoteCommands(ctx: Context, config: MemoryNoteConfig): void {
  const anyCtx = ctx as unknown as {
    commands?: { register?: (spec: { name: string; description: string; execute: (args: { argv?: string[]; cwd?: string }) => Promise<string> }) => void };
  };
  if (typeof anyCtx.commands?.register !== "function") return;

  anyCtx.commands.register({
    name: "memory",
    description: "Manage workspace memories (list, search, history, diff, rollback, delete, workspace-*).",
    execute: async ({ argv = [], cwd }) => {
      const [action, ...rest] = argv;
      const subcommand = action ? COMMAND_SUBCOMMANDS[action] : undefined;
      if (!subcommand) {
        return `Usage: /memory <${Object.keys(COMMAND_SUBCOMMANDS).join("|")}> [json_args]`;
      }
      const payload: Record<string, unknown> = rest[0] ? (JSON.parse(rest[0]) as Record<string, unknown>) : {};
      if (!subcommand.startsWith("workspace-") && payload.workspace_id === undefined) {
        const resolved = (await runCore(config, "workspace-resolve", { path: cwd ?? process.cwd() })) as { workspace?: { id: number } } | undefined;
        if (resolved?.workspace?.id) payload.workspace_id = resolved.workspace.id;
      }
      const result = await runCore(config, subcommand, payload as never);
      return JSON.stringify(result, null, 2);
    },
  });
}
