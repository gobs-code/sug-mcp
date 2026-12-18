import { createHash, randomUUID } from "node:crypto";
export const hash = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");
export const newId = (): string => randomUUID();
// Conservative UTF-8 byte budget: handles CJK, emoji and dense code punctuation
// without assuming prose-style four-characters-per-token compression.
// This is a shared estimate, not a model-specific tokenizer.
export const estimateTokens = (text: string): number =>
  Buffer.byteLength(text, "utf8");
