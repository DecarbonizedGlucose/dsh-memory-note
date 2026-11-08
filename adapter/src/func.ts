// The tool catalog: one Harness tool per business subcommand of the Go core
// (protocol §5). version and help are internal core commands, not tools.
//
// - Read tools execute directly.
// - Write tools ask the user through ctx.approval (the Harness approval
//   mechanism) before spawning the core; only 'allowed-once' grants.
// - workspace_id / path may be omitted in tool arguments: the adapter fills
//   them from the agent's session cwd, so models never fabricate WIDs.
import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolExecution } from "@deepseek-ai/dsh-tools";
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval";
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkCoreVersion, CoreError, CoreErrorCode, runCore, type CoreOptions, type JsonValue } from "./core.js";
import { boundTotal, RENDER_BUDGET, TRUST_NOTICE, truncateUtf8 } from "./render-bounds.js";
import { protocolMajor } from "./version.js";

export interface MemoryNoteConfig {
  binaryPath: string;
  timeoutMs: number;
  home?: string;
  /** Extra environment merged over process.env for core children (tests). */
  env?: NodeJS.ProcessEnv;
}

export function coreOptions(config: MemoryNoteConfig): CoreOptions {
  return {
    binaryPath: config.binaryPath,
    timeoutMs: config.timeoutMs,
    home: config.home,
    env: config.env,
  };
}

// ---------------------------------------------------------------------------
// Parameter specs (shared with the fixture-conformance test)

export interface ParamSpec {
  type: "string" | "number" | "boolean" | "array" | "object";
  required?: boolean;
  description?: string;
  items?: ParamSpec;
  properties?: Record<string, ParamSpec>;
  additionalProperties?: boolean;
}

const workspaceId: ParamSpec = {
  type: "number",
  description:
    "Workspace ID. Omit to use the agent's current workspace; the tool resolves it automatically.",
};

const memoryId: ParamSpec = {
  type: "string",
  required: true,
  description: "The memory ID returned by memory_get / memory_create.",
};

const expectedVersion: ParamSpec = {
  type: "number",
  required: true,
  description: "The version the caller read last; a mismatch fails with version_conflict.",
};

const memoryInputParams: Record<string, ParamSpec> = {
  content: { type: "string", required: true, description: "The fact to remember." },
  kind: {
    type: "string",
    required: true,
    description: "The memory's track: fact (a durable conclusion) or note (a transient note).",
  },
  label: { type: "string", description: "An open caller-defined tag; empty means unset." },
  branches: {
    type: "array",
    items: { type: "string" },
    description: "Git branches this memory is limited to; omit (or empty) for all branches.",
  },
  source: { type: "array", items: { type: "string" }, description: "Source identifiers." },
  metadata: {
    type: "object",
    additionalProperties: true,
    description: "Caller-defined extension information.",
  },
};

const memoryInput: ParamSpec = {
  type: "object",
  properties: memoryInputParams,
  additionalProperties: false,
  description: "Memory content, track, and metadata.",
};

const searchFilter: ParamSpec = {
  type: "object",
  properties: {
    kinds: { type: "array", items: { type: "string" }, description: "Exact kind matches (OR)." },
    labels: { type: "array", items: { type: "string" }, description: "Exact label matches (OR)." },
    created_after: { type: "string", description: "RFC 3339 lower bound, inclusive." },
    created_before: { type: "string", description: "RFC 3339 upper bound, inclusive." },
    updated_after: { type: "string", description: "RFC 3339 lower bound, inclusive." },
    updated_before: { type: "string", description: "RFC 3339 upper bound, inclusive." },
  },
  additionalProperties: false,
  description: "Exact-match filter dimensions.",
};

export const parameterSpecs: Record<string, Record<string, ParamSpec>> = {
  "workspace-resolve": {
    path: { type: "string", description: "Absolute workspace path. Defaults to the agent's cwd." },
  },
  "workspace-register": {
    path: { type: "string", required: true, description: "Absolute workspace path to register." },
  },
  "workspace-rebind": {
    workspace_id: workspaceId,
    path: { type: "string", required: true, description: "New absolute path after a move or rename." },
  },
  "workspace-clear": { workspace_id: workspaceId },
  "workspace-delete": { workspace_id: workspaceId },
  "memory-search": {
    workspace_id: workspaceId,
    query: { type: "string", description: "Free-text terms matched by the local FTS5 index." },
    filter: searchFilter,
    limit: { type: "number", description: "1..20, default 8." },
    branch: {
      type: "string",
      description:
        "Restrict results to memories visible on this git branch. Omit to auto-detect the agent's current branch; a memory with no branch restriction is always visible.",
    },
    cursor: { type: "string", description: "Opaque pagination cursor; pass back verbatim." },
  },
  "memory-list": {
    workspace_id: workspaceId,
    limit: { type: "number", description: "1..200, default 50." },
    cursor: { type: "string", description: "Opaque pagination cursor; pass back verbatim." },
  },
  "memory-get": {
    workspace_id: workspaceId,
    memory_id: memoryId,
    version: { type: "number", description: "Read that exact historical version instead of the current one." },
  },
  "memory-history": { workspace_id: workspaceId, memory_id: memoryId },
  "memory-diff": {
    workspace_id: workspaceId,
    memory_id: memoryId,
    from_version: { type: "number", required: true, description: "First version to compare." },
    to_version: { type: "number", required: true, description: "Second version to compare; must differ." },
  },
  "memory-create": {
    workspace_id: workspaceId,
    content: { type: "string", required: true, description: "The fact to remember." },
    kind: {
      type: "string",
      required: true,
      description: "The memory's track: fact (a durable conclusion) or note (a transient note).",
    },
    label: { type: "string", description: "An open caller-defined tag." },
    branches: {
      type: "array",
      items: { type: "string" },
      description: "Git branches this memory is limited to; omit (or empty) for all branches.",
    },
    source: { type: "array", items: { type: "string" }, description: "Source identifiers." },
    metadata: {
      type: "object",
      additionalProperties: true,
      description: "Caller-defined extension information.",
    },
    reason: { type: "string", description: "Why this is being recorded (audit only)." },
  },
  "memory-update": {
    workspace_id: workspaceId,
    memory_id: memoryId,
    expected_version: expectedVersion,
    content: { type: "string", description: "Whole replacement of the content." },
    kind: { type: "string", description: "Whole replacement; one of fact or note." },
    label: { type: "string", description: 'Whole replacement; "" clears.' },
    branches: {
      type: "array",
      items: { type: "string" },
      description: "Whole replacement; [] clears the restriction (all branches).",
    },
    source: { type: "array", items: { type: "string" }, description: "Whole replacement; [] clears." },
    metadata: {
      type: "object",
      additionalProperties: true,
      description: "Whole replacement; {} clears.",
    },
    reason: { type: "string", description: "Why this revision is made (audit only)." },
  },
  "memory-supersede": {
    workspace_id: workspaceId,
    memory_id: memoryId,
    expected_version: expectedVersion,
    new: { ...memoryInput, required: true },
    reason: { type: "string", description: "Why the old fact is replaced (audit only)." },
  },
  "memory-invalidate": {
    workspace_id: workspaceId,
    memory_id: memoryId,
    expected_version: expectedVersion,
    reason: { type: "string", description: "Why the fact is no longer true (audit only)." },
  },
  "memory-delete": { workspace_id: workspaceId, memory_id: memoryId, expected_version: expectedVersion },
};

export const WRITE_TOOLS = new Set([
  "workspace_register",
  "workspace_rebind",
  "workspace_clear",
  "workspace_delete",
  "memory_create",
  "memory_update",
  "memory_supersede",
  "memory_invalidate",
  "memory_delete",
]);


export { CoreError, CoreErrorCode, runCore, type CoreOptions, type JsonValue };
