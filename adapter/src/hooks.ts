import type { Context } from "@deepseek-ai/cordis";
import { runCore, type MemoryNoteConfig } from "./func.js";

type DigestMemory = {
  memory_id: string;
  kind: string;
  label?: string;
  version: number;
  snippet: string;
  updated_at: string;
};

export function formatDigestInjection(
  memories: Array<{ memory_id: string; kind: string; label?: string; version: number; snippet: string }>,
): string {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => {
    const label = m.label ? `, ${m.label}` : "";
    return `- ${m.memory_id} (${m.kind}${label}, v${m.version}): ${m.snippet}`;
  });
  return `[Memory Digest] Recent workspace memory updates (call memory_get for full content):\n${lines.join("\n")}`;
}

export function registerMemoryDigestHook(ctx: Context, config: MemoryNoteConfig): void {
  const anyCtx = ctx as unknown as { on?: (event: string, cb: (payload: any) => Promise<void> | void) => void };
  if (typeof anyCtx.on !== "function") return;
  let lastSeenUpdatedAt: number | undefined;

  anyCtx.on("agent/pre-step", async (stepCtx: any) => {
    try {
      const cwd = stepCtx?.cwd ?? process.cwd();
      const resolved = (await runCore(config, "workspace-resolve", { path: cwd })) as { workspace?: { workspace_id: number } } | undefined;
      const wid = resolved?.workspace?.workspace_id;
      if (!wid) return;
      const req: Record<string, string | number> = { workspace_id: wid, limit: 5 };
      if (lastSeenUpdatedAt !== undefined) req.since = lastSeenUpdatedAt;
      const digest = (await runCore(config, "memory-digest", req)) as { memories?: DigestMemory[] } | undefined;
      const memories = digest?.memories ?? [];
      if (memories.length === 0) return;
      for (const m of memories) {
        const ts = Math.floor(Date.parse(m.updated_at) / 1000);
        if (Number.isFinite(ts) && (lastSeenUpdatedAt === undefined || ts > lastSeenUpdatedAt)) {
          lastSeenUpdatedAt = ts;
        }
      }
      const note = formatDigestInjection(memories);
      if (note && stepCtx && typeof stepCtx === "object") {
        if (typeof stepCtx.systemPrompt === "string") {
          stepCtx.systemPrompt = `${stepCtx.systemPrompt}\n\n${note}`;
        } else if (Array.isArray(stepCtx.messages)) {
          stepCtx.messages.push({ role: "system", content: note });
        }
      }
    } catch {
      // Never block the agent loop if memory digest fails.
    }
  });
}
