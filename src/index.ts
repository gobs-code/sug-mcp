#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GraphEngine } from "./engine/graphEngine.js";
import { traceSchema, evidenceSchema } from "./types.js";
const server = new McpServer({ name: "sug-mcp", version: "0.1.0" });
const repo_path = z.string().trim().min(1).optional();
function tool(
  name: string,
  description: string,
  schema: z.ZodObject,
  action: (engine: GraphEngine, args: any) => unknown,
) {
  server.registerTool(
    name,
    { description, inputSchema: schema },
    async (raw: unknown) => {
      let engine: GraphEngine | undefined;
      try {
        const args = schema.parse(raw) as Record<string, any>;
        engine = new GraphEngine(
          args.repo_path ?? process.env.SUG_REPO_PATH ?? process.cwd(),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(action(engine, args)),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      } finally {
        engine?.close();
      }
    },
  );
}
tool(
  "sug_sync_repo",
  "Incrementally synchronize repository facts",
  z.object({ repo_path }).strict(),
  (e) => e.syncRepo(),
);
tool(
  "sug_get_context",
  "Retrieve cognitive traces within a strict serialized token budget",
  z
    .object({
      query: z.string().trim().min(1),
      entry_symbols: z.array(z.string().min(1)).optional(),
      max_tokens: z.number().int().min(100).max(1000000).optional(),
      repo_path,
    })
    .strict(),
  (e, a) => e.getContextBudgeted(a.query, a.entry_symbols, a.max_tokens),
);
tool(
  "sug_record_trace_batch",
  "Atomically record evidence-backed traces",
  z
    .object({
      traces: z.array(traceSchema).min(1).max(1000),
      agent_id: z.string().trim().min(1),
      anchor_commit: z.string().trim().min(1).optional(),
      repo_path,
    })
    .strict(),
  (e, a) => e.recordTraceBatch(a.traces, a.agent_id, a.anchor_commit),
);
tool(
  "sug_verify_or_refute_trace",
  "Confirm, refute or supersede a cognitive trace",
  z
    .object({
      trace_id: z.string().min(1),
      verdict: z.enum(["confirm", "refute", "supersede"]),
      evidence: evidenceSchema,
      agent_id: z.string().trim().min(1),
      replacement_trace: traceSchema.optional(),
      repo_path,
    })
    .strict(),
  (e, a) =>
    e.verifyOrRefuteTrace(
      a.trace_id,
      a.verdict,
      a.evidence,
      a.agent_id,
      a.replacement_trace,
    ),
);
tool(
  "sug_suggest_next",
  "Prioritize conflicts, stale traces and remaining uncertainty",
  z
    .object({
      focus_symbol: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      repo_path,
    })
    .strict(),
  (e, a) => e.suggestNext(a.focus_symbol, a.limit),
);
await server.connect(new StdioServerTransport());
