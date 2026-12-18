import { z } from "zod";
const nonempty = z.string().trim().min(1);
export const evidenceSchema = z
  .array(
    z
      .object({
        kind: z.enum(["symbol", "file", "commit", "test", "command"]),
        ref: nonempty,
      })
      .strict(),
  )
  .min(1);
export const linkSchema = z
  .object({
    to_id: nonempty,
    to_kind: z.enum(["symbol", "file", "trace"]),
    link_type: z.enum([
      "ANNOTATES",
      "SUPPORTS",
      "CONTRADICTS",
      "SUPERSEDES",
      "DERIVED_FROM",
    ]),
  })
  .strict();
export const traceSchema = z
  .object({
    trigger_type: nonempty,
    before_state: nonempty,
    pivoting_evidence: evidenceSchema,
    updated_conclusion: nonempty,
    remaining_uncertainty: z.string().default(""),
    confidence: z.number().min(0).max(1).default(0.5),
    links: z.array(linkSchema).default([]),
    contradicts_trace_ids: z.array(nonempty).default([]),
  })
  .strict();
export type TraceInput = z.infer<typeof traceSchema>;
export interface SymbolRow {
  id: string;
  file_path: string;
  name: string;
  kind: string;
  signature: string;
  body_hash: string;
  start_line: number;
  end_line: number;
}
export interface IndexedFile {
  path: string;
  merkle_hash: string;
  symbols: SymbolRow[];
  calls: { caller_symbol_id: string; callee_name: string }[];
}
export interface SymbolIndexer {
  index(path: string, text: string): Pick<IndexedFile, "symbols" | "calls">;
}
export type Row = Record<string, any>;
