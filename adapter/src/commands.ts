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
    inject?: (deps: string[], cb: (subCtx: any) => void) => void;
  };
  if (typeof anyCtx.inject !== "function") return;

  anyCtx.inject(["commands"], (subCtx: any) => {
    if (typeof subCtx?.commands?.register !== "function") return;
    subCtx.commands.register({
      definitionId: "dsh-memory-note/memory",
      name: "memory",
      description: "Manage workspace memories (list, search, history, diff, rollback, delete, workspace-*).",
      input: { hint: "<list|search|history|diff|rollback|delete|workspace-*> [json_args]" },
      handler: async (invocation: { input?: string; cwd?: string }) => {
        const raw = (invocation?.input ?? "").trim();
        const [action, ...rest] = raw ? raw.split(/\s+/) : [];
        const subcommand = action ? COMMAND_SUBCOMMANDS[action] : undefined;
        if (!subcommand) {
          return {
            kind: "local",
            output: `Usage: /memory <${Object.keys(COMMAND_SUBCOMMANDS).join("|")}> [json_args]`,
          };
        }
        const jsonArg = rest.join(" ").trim();
        const payload: Record<string, unknown> = jsonArg ? (JSON.parse(jsonArg) as Record<string, unknown>) : {};
        if (!subcommand.startsWith("workspace-") && payload.workspace_id === undefined) {
          const resolved = (await runCore(config, "workspace-resolve", {
            path: invocation?.cwd ?? process.cwd(),
          })) as { workspace?: { id: number } } | undefined;
          if (resolved?.workspace?.id) payload.workspace_id = resolved.workspace.id;
        }
        const result = await runCore(config, subcommand, payload as never);
        return { kind: "local", output: JSON.stringify(result, null, 2) };
      },
    });
  });
}
