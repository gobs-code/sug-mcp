import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { GraphEngine } from "../dist/engine/graphEngine.js";
import { ASTIndexer } from "../dist/indexer/scanner.js";
import { estimateTokens } from "../dist/utils/hashAndTokens.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const repo = mkdtempSync("/tmp/sug-e2e-");
let engine;
let client;
const log = (n, label, data) =>
  console.log(`PASS ${n}: ${label}`, JSON.stringify(data ?? {}));
try {
  writeFileSync(
    join(repo, "math.ts"),
    "export function add(a: number, b: number) { return a + b; }\nexport function caller() { return add(1, 2); }\ninterface Input { x: number }\ntype Result = number;\nclass Counter { count() { return add(1, 1); } }",
  );
  writeFileSync(join(repo, "other.js"), 'export const greet = () => "hello";');
  writeFileSync(
    join(repo, "worker.py"),
    "class Worker:\n    def run(self):\n        return 1\n",
  );
  writeFileSync(join(repo, "notes.txt"), "unsupported file skeleton");
  let parseCount = 0;
  const ast = new ASTIndexer();
  engine = new GraphEngine(repo, {
    index(path, text) {
      parseCount++;
      return ast.index(path, text);
    },
  });
  const first = engine.syncRepo();
  assert.equal(first.files_added, 4);
  assert.equal(parseCount, 4);
  const second = engine.syncRepo();
  assert.equal(parseCount, 4);
  assert.equal(second.merkle_root, first.merkle_root);
  for (const k of [
    "files_added",
    "files_modified",
    "files_deleted",
    "symbols_updated",
    "traces_marked_stale",
  ])
    assert.equal(second[k], 0);
  assert(engine.all("SELECT * FROM symbols").some((s) => s.name === "greet"));
  assert(
    engine
      .all("SELECT * FROM symbols")
      .some((s) => s.file_path === "worker.py" && s.kind === "function"),
  );
  log(1, "full and incremental sync", first);
  const add = engine.get("SELECT * FROM symbols WHERE name='add'");
  const caller = engine.get("SELECT * FROM symbols WHERE name='caller'");
  assert(add && caller);
  assert.equal(
    engine.get("SELECT * FROM symbol_calls WHERE caller_symbol_id=?", caller.id)
      .callee_symbol_id,
    add.id,
  );
  const trace = (patch = {}) => ({
    trigger_type: "invariant",
    before_state: "add behavior unknown",
    pivoting_evidence: [{ kind: "symbol", ref: add.id }],
    updated_conclusion: "add returns the sum of both inputs",
    remaining_uncertainty: "Check overflow behavior",
    confidence: 0.5,
    ...patch,
  });
  for (const bad of [[], [{ kind: "file", ref: "   " }]])
    assert.throws(() =>
      engine.recordTraceBatch([trace({ pivoting_evidence: bad })], "agent-a"),
    );
  assert.equal(engine.get("SELECT count(*) AS n FROM traces").n, 0);
  log(2, "invalid evidence rejected");
  const batch = engine.recordTraceBatch(
    [
      trace(),
      trace({
        trigger_type: "gotcha",
        updated_conclusion: "add accepts negative inputs",
      }),
    ],
    "agent-a",
  );
  assert.equal(batch.conflicts_detected, 0);
  assert(
    engine.all("SELECT * FROM traces").every((t) => t.status === "ACTIVE"),
  );
  const callerId = engine.recordTraceBatch(
    [
      trace({
        pivoting_evidence: [{ kind: "symbol", ref: caller.id }],
        updated_conclusion: "caller depends on add",
      }),
    ],
    "agent-a",
  ).created_ids[0];
  log(3, "complementary traces coexist", batch);
  // Invalid second trace must roll back the first, including graph links.
  const before = engine.get("SELECT count(*) AS n FROM traces").n;
  assert.throws(() =>
    engine.recordTraceBatch(
      [
        trace(),
        trace({
          links: [
            { to_id: "missing", to_kind: "symbol", link_type: "ANNOTATES" },
          ],
        }),
      ],
      "agent-a",
    ),
  );
  assert.equal(engine.get("SELECT count(*) AS n FROM traces").n, before);
  engine.close();
  engine = new GraphEngine(repo);
  for (const budget of [4000, 150, 100]) {
    const context = engine.getContextBudgeted("add", [add.id], budget);
    assert(context.used_tokens <= budget);
    assert.equal(context.used_tokens, estimateTokens(JSON.stringify(context)));
    if (budget === 4000)
      assert(context.traces.some((t) => batch.created_ids.includes(t.id)));
  }
  log(4, "new session retrieval and hard budgets", {
    budgets: [4000, 150, 100],
  });
  for (let budget = 100; budget <= 5000; budget += 37) {
    const c = engine.getContextBudgeted("add", [add.id], budget);
    assert(c.used_tokens <= budget);
    assert.equal(c.used_tokens, estimateTokens(JSON.stringify(c)));
  }
  writeFileSync(
    join(repo, "math.ts"),
    "export function add(a: number, b: number) { return a + b + 1; }\nexport function caller() { return add(1, 2); }",
  );
  const changed = engine.syncRepo();
  assert.equal(changed.files_modified, 1);
  assert.equal(changed.traces_marked_stale, 3);
  assert.equal(
    engine.get("SELECT status FROM traces WHERE id=?", callerId).status,
    "STALE",
  );
  assert(engine.suggestNext().nodes.every((t) => t.status === "STALE"));
  const staleContext = engine.getContextBudgeted("add", [], 6000);
  assert(staleContext.warnings.some((w) => w.startsWith("STALE")));
  log(5, "body changes invalidate anchors and precise callers", changed);
  const ev = [{ kind: "test", ref: "test/add passes" }];
  const confirmed = engine.verifyOrRefuteTrace(
    batch.created_ids[0],
    "confirm",
    ev,
    "agent-c",
  );
  assert.equal(confirmed.status, "ACTIVE");
  assert.equal(confirmed.confidence, 0.65);
  assert(
    engine.get(
      "SELECT last_verified_at FROM traces WHERE id=?",
      batch.created_ids[0],
    ).last_verified_at,
  );
  const replaced = engine.verifyOrRefuteTrace(
    batch.created_ids[1],
    "supersede",
    ev,
    "agent-c",
    trace({ updated_conclusion: "add includes an offset" }),
  );
  assert.equal(replaced.status, "REFUTED");
  assert(
    engine.get(
      "SELECT * FROM trace_links WHERE from_trace_id=? AND link_type='SUPERSEDES'",
      replaced.replacement_id,
    ),
  );
  assert.equal(
    engine.verifyOrRefuteTrace(replaced.replacement_id, "refute", ev, "agent-c")
      .status,
    "REFUTED",
  );
  const conflict = engine.recordTraceBatch(
    [
      trace({
        updated_conclusion: "add no longer returns only a sum",
        contradicts_trace_ids: [batch.created_ids[0]],
      }),
    ],
    "agent-c",
  );
  assert(conflict.conflicts_detected > 0);
  assert.equal(engine.suggestNext().nodes[0].status, "CONFLICT");
  assert(
    engine
      .getContextBudgeted("add", [], 8000)
      .warnings.some((w) => w.startsWith("CONFLICT")),
  );
  // Adding a same-name function must unbind all formerly unique edges.
  writeFileSync(
    join(repo, "ambiguous.ts"),
    "export function add() { return 0; }",
  );
  engine.syncRepo();
  assert.equal(
    engine.get(
      "SELECT callee_symbol_id FROM symbol_calls WHERE caller_symbol_id=?",
      caller.id,
    ).callee_symbol_id,
    null,
  );
  rmSync(join(repo, "ambiguous.ts"));
  assert.equal(engine.syncRepo().files_deleted, 1);
  assert.equal(
    engine.get(
      "SELECT callee_symbol_id FROM symbol_calls WHERE caller_symbol_id=?",
      caller.id,
    ).callee_symbol_id,
    add.id,
  );
  writeFileSync(join(repo, "broken.ts"), "export function broken( {");
  writeFileSync(join(repo, "binary.dat"), Buffer.from([0, 1, 255]));
  engine.syncRepo();
  assert.equal(
    engine.all("SELECT * FROM symbols WHERE file_path=?", "broken.ts").length,
    1,
  );
  assert.equal(
    engine.all("SELECT * FROM symbols WHERE file_path=?", "binary.dat").length,
    1,
  );
  assert.equal(engine.get("PRAGMA journal_mode").journal_mode, "wal");
  assert.equal(engine.get("PRAGMA foreign_keys").foreign_keys, 1);
  assert.equal(engine.all("PRAGMA foreign_key_check").length, 0);
  engine.close();
  engine = undefined;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/index.js")],
    env: { ...process.env, SUG_REPO_PATH: repo },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (b) => (stderr += b.toString()));
  client = new Client({ name: "sug-e2e", version: "1.0.0" });
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(
    list.tools.map((t) => t.name).sort(),
    [
      "sug_sync_repo",
      "sug_get_context",
      "sug_record_trace_batch",
      "sug_verify_or_refute_trace",
      "sug_suggest_next",
    ].sort(),
  );
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call("sug_sync_repo", {})).files_modified, 0);
  const ctx = await call("sug_get_context", { query: "add", max_tokens: 150 });
  assert(ctx.used_tokens <= 150);
  await call("sug_suggest_next", {});
  const protocolTrace = await call("sug_record_trace_batch", {
    traces: [trace({ updated_conclusion: "MCP round trip evidence verified" })],
    agent_id: "protocol",
  });
  await call("sug_verify_or_refute_trace", {
    trace_id: protocolTrace.created_ids[0],
    verdict: "confirm",
    evidence: ev,
    agent_id: "protocol",
  });
  const invalid = await client.callTool({
    name: "sug_record_trace_batch",
    arguments: {
      traces: [trace({ pivoting_evidence: [] })],
      agent_id: "invalid",
    },
  });
  assert.equal(invalid.isError, true);
  const unknown = await client.callTool({
    name: "sug_verify_or_refute_trace",
    arguments: {
      trace_id: "missing",
      verdict: "confirm",
      evidence: ev,
      agent_id: "protocol",
    },
  });
  assert.equal(unknown.isError, true);
  const extra = await client.callTool({
    name: "sug_sync_repo",
    arguments: { unexpected: true },
  });
  assert.equal(extra.isError, true);
  await call("sug_sync_repo", {});
  await client.close();
  client = undefined;
  log(6, "confirm/supersede/refute/conflict and real MCP stdio", {
    tools: list.tools.map((t) => t.name),
    confidence: confirmed.confidence,
    stderr_only: stderr.trim(),
  });
  console.log(
    "ALL 6 SCENARIOS PASSED (including atomic rollback, ambiguity and error recovery)",
  );
} finally {
  if (client) await client.close();
  engine?.close();
  rmSync(repo, { recursive: true, force: true });
}
