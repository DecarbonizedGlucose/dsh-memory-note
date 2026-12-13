import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { coreOptions, runCore, type MemoryNoteConfig } from "./func.js";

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
  const anyCtx = ctx as unknown as {
    on?: (event: string, cb: (payload: any, next: () => Promise<any>) => Promise<any>) => void;
  };
  if (typeof anyCtx.on !== "function") return;
  let lastSeenUpdatedAt: number | undefined;

  anyCtx.on("agent/pre-step", async (stepCtx: any, next: () => Promise<any>) => {
    const decision = await next();
    if (!decision || decision.kind !== "enter" || !Array.isArray(decision.messages)) {
      return decision;
    }
    try {
      const sessionCwd = stepCtx?.agent?.session?.header?.cwd ?? stepCtx?.session?.header?.cwd ?? stepCtx?.cwd;
      if (typeof sessionCwd !== "string" || !sessionCwd) return decision;
      const opts = coreOptions(config);
      const resolved = (await runCore(opts, "workspace-resolve", { path: sessionCwd })) as
        | { workspace?: { workspace_id: number } }
        | undefined;
      const wid = resolved?.workspace?.workspace_id;
      if (!wid) return decision;
      const req: Record<string, string | number> = { workspace_id: wid, limit: 5 };
      if (lastSeenUpdatedAt !== undefined) req.since = lastSeenUpdatedAt;
      const digest = (await runCore(opts, "memory-digest", req)) as { memories?: DigestMemory[] } | undefined;
      const memories = digest?.memories ?? [];
      if (memories.length === 0) return decision;
      for (const m of memories) {
        const ts = Math.floor(Date.parse(m.updated_at) / 1000);
        if (Number.isFinite(ts) && (lastSeenUpdatedAt === undefined || ts > lastSeenUpdatedAt)) {
          lastSeenUpdatedAt = ts;
        }
      }
      const note = formatDigestInjection(memories);
      if (!note) return decision;
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `msg-digest-${randomUUID()}`,
            role: "user",
            source: { kind: "memory-digest" },
            content: [{ type: "text", text: note }],
          },
        ],
      };
    } catch {
      return decision;
    }
  });
}
