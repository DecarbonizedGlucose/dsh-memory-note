import type { Context } from "@deepseek-ai/cordis";
import { coreOptions, runCore, type MemoryNoteConfig } from "./func.js";

function formatCommandResult(action: string, res: any): string {
  if (action === "list" || action === "search") {
    const items = Array.isArray(res?.memories) ? res.memories : [];
    if (items.length === 0) return `Memory ${action}: no memories found in this workspace.`;
    const lines = items.map((m: any) => {
      const label = m.label ? ` [${m.label}]` : "";
      const snippet = m.snippet ? ` — ${m.snippet}` : "";
      const state = m.state ? ` (${m.state})` : "";
      return `• ${m.memory_id} v${m.version} (${m.kind})${label}${state}${snippet}`;
    });
    if (res?.next_cursor) lines.push(`Next cursor: ${res.next_cursor}`);
    return `Memory ${action} (${items.length}):\n${lines.join("\n")}`;
  }
  if (action === "get" && res?.memory) {
    const m = res.memory;
    const label = m.label ? ` [${m.label}]` : "";
    return `${m.memory_id} v${m.version} (${m.kind}, ${m.state})${label}\n${m.content}`;
  }
  if (action === "register" || action === "resolve") {
    if (!res?.workspace) {
      return "Workspace is not registered. Run: /memory register";
    }
    const w = res.workspace;
    return `Workspace #${w.workspace_id}: ${w.path}`;
  }
  return JSON.stringify(res, null, 2);
}

const USAGE =
  "Usage: /memory <list [limit]|search <query>|get <id> [ver]|history <id>|diff <id> <v1> <v2>|rollback <id> <ver> <target> [reason]|delete <id> <ver>|register [path]|resolve [path]>";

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
      description: "Manage workspace memories (list, search, get, history, diff, rollback, delete, register).",
      input: { hint: "<list|search <query>|get <id>|history <id>|delete <id> <ver>|register>" },
      handler: async (invocation: { rawInput?: string; agent?: { session?: { header?: { cwd?: unknown } } } }) => {
        try {
          const raw = (invocation?.rawInput ?? "").trim();
          const parts = raw ? raw.split(/\s+/) : [];
          const action = (parts[0] ?? "list").toLowerCase();
          const args = parts.slice(1);
          const sessionCwd = invocation?.agent?.session?.header?.cwd;
          const cwd = typeof sessionCwd === "string" && sessionCwd ? sessionCwd : undefined;
          const opts = coreOptions(config);

          if (action === "register" || action === "resolve") {
            const targetPath = args.join(" ").trim() || cwd;
            if (!targetPath) {
              return { kind: "error", text: "Cannot determine session workspace path. Pass an explicit path." };
            }
            const res = await runCore(opts, `workspace-${action}`, { path: targetPath });
            return { kind: "success", text: formatCommandResult(action, res) };
          }
          if (!cwd) {
            return { kind: "error", text: "Cannot determine session workspace path (fail-closed)." };
          }

          const resolved = (await runCore(opts, "workspace-resolve", { path: cwd })) as
            | { workspace?: { workspace_id: number } }
            | undefined;
          const wid = resolved?.workspace?.workspace_id;
          if (!wid) {
            return { kind: "error", text: `Workspace not registered for ${cwd}. Run: /memory register` };
          }

          switch (action) {
            case "list": {
              const limit = args[0] ? Number(args[0]) : 20;
              const res = await runCore(opts, "memory-list", { workspace_id: wid, limit });
              return { kind: "success", text: formatCommandResult("list", res) };
            }
            case "search": {
              const query = args.join(" ").trim();
              if (!query) return { kind: "error", text: "Usage: /memory search <query>" };
              const res = await runCore(opts, "memory-search", { workspace_id: wid, query });
              return { kind: "success", text: formatCommandResult("search", res) };
            }
            case "get": {
              if (!args[0]) return { kind: "error", text: "Usage: /memory get <memory_id> [version]" };
              const payload: Record<string, string | number> = { workspace_id: wid, memory_id: args[0] };
              if (args[1]) payload.version = Number(args[1]);
              const res = await runCore(opts, "memory-get", payload);
              return { kind: "success", text: formatCommandResult("get", res) };
            }
            case "history": {
              if (!args[0]) return { kind: "error", text: "Usage: /memory history <memory_id>" };
              const res = await runCore(opts, "memory-history", { workspace_id: wid, memory_id: args[0] });
              return { kind: "success", text: JSON.stringify(res, null, 2) };
            }
            case "diff": {
              if (args.length < 3) return { kind: "error", text: "Usage: /memory diff <memory_id> <from_v> <to_v>" };
              const res = await runCore(opts, "memory-diff", {
                workspace_id: wid,
                memory_id: args[0],
                from_version: Number(args[1]),
                to_version: Number(args[2]),
              });
              return { kind: "success", text: JSON.stringify(res, null, 2) };
            }
            case "rollback": {
              if (args.length < 3) {
                return { kind: "error", text: "Usage: /memory rollback <memory_id> <expected_v> <target_v> [reason]" };
              }
              const payload: Record<string, string | number> = {
                workspace_id: wid,
                memory_id: args[0],
                expected_version: Number(args[1]),
                target_version: Number(args[2]),
              };
              if (args.length > 3) payload.reason = args.slice(3).join(" ");
              const res = await runCore(opts, "memory-rollback", payload);
              return { kind: "success", text: JSON.stringify(res, null, 2) };
            }
            case "delete": {
              if (args.length < 2) return { kind: "error", text: "Usage: /memory delete <memory_id> <expected_v>" };
              const res = await runCore(opts, "memory-delete", {
                workspace_id: wid,
                memory_id: args[0],
                expected_version: Number(args[1]),
              });
              return { kind: "success", text: JSON.stringify(res, null, 2) };
            }
            default:
              return { kind: "error", text: USAGE };
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { kind: "error", text: msg };
        }
      },
    });
  });
}
