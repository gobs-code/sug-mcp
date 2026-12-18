import { realpathSync, statSync } from "node:fs";
import { openDatabase, transaction } from "../db/database.js";
import { ASTIndexer, scan, merkleRoot } from "../indexer/scanner.js";
import { hash, newId, estimateTokens } from "../utils/hashAndTokens.js";
import { defaults } from "../config.js";
import {
  traceSchema,
  evidenceSchema,
  type TraceInput,
  type Row,
  type SymbolIndexer,
  type IndexedFile,
} from "../types.js";
export class GraphEngine {
  readonly db;
  readonly repo: string;
  constructor(
    repo: string,
    readonly indexer: SymbolIndexer = new ASTIndexer(),
  ) {
    this.repo = realpathSync(repo);
    if (!statSync(this.repo).isDirectory())
      throw Error("repo_path must be a directory");
    this.db = openDatabase(this.repo);
  }
  close() {
    this.db.close();
  }
  all(sql: string, ...args: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  get(sql: string, ...args: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  run(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).run(...args);
  }
  syncRepo() {
    const files = scan(this.repo);
    const now = new Date().toISOString();
    return transaction(this.db, () => {
      const old = new Map(
        this.all("SELECT * FROM files").map((f) => [f.path, f]),
      );
      const nextPaths = new Set(files.map((f) => f.path));
      const deleted = [...old.keys()].filter((p) => !nextPaths.has(p));
      const modified = files.filter(
        (f) =>
          old.has(f.path) && old.get(f.path)!.merkle_hash !== f.merkle_hash,
      );
      const added = files.filter((f) => !old.has(f.path));
      const parsed: IndexedFile[] = [];
      const changed = new Set<string>();
      const affectedFiles = new Set([
        ...deleted,
        ...modified.map((f) => f.path),
      ]);
      for (const f of [...added, ...modified]) {
        let indexed;
        try {
          indexed = this.indexer.index(f.path, f.read());
        } catch {
          indexed = new ASTIndexer().index(f.path, "");
        } // Each bad parser result falls back to a file node.
        const unique = new Map(indexed.symbols.map((s) => [s.id, s]));
        indexed.symbols = [...unique.values()];
        const previous = this.all(
          "SELECT * FROM symbols WHERE file_path=?",
          f.path,
        );
        const current = new Map(indexed.symbols.map((s) => [s.id, s]));
        for (const s of previous) {
          const n = current.get(s.id);
          if (!n || n.body_hash !== s.body_hash || n.signature !== s.signature)
            changed.add(s.id);
        }
        parsed.push({ ...f, ...indexed });
      }
      for (const p of deleted)
        for (const s of this.all("SELECT id FROM symbols WHERE file_path=?", p))
          changed.add(s.id);
      const targets = new Set(changed);
      for (const id of changed)
        for (const c of this.all(
          "SELECT caller_symbol_id FROM symbol_calls WHERE callee_symbol_id=?",
          id,
        ))
          targets.add(c.caller_symbol_id);
      const stale = new Set<string>();
      for (const id of targets)
        for (const t of this.all(
          "SELECT t.id FROM traces t JOIN trace_links l ON l.from_trace_id=t.id WHERE t.status='ACTIVE' AND l.to_kind='symbol' AND l.link_type='ANNOTATES' AND l.to_id=?",
          id,
        ))
          stale.add(t.id);
      for (const p of affectedFiles)
        for (const t of this.all(
          "SELECT t.id FROM traces t JOIN trace_links l ON l.from_trace_id=t.id WHERE t.status='ACTIVE' AND l.to_kind='file' AND l.link_type='ANNOTATES' AND l.to_id=?",
          p,
        ))
          stale.add(t.id);
      for (const id of stale)
        this.run(
          "UPDATE traces SET status='STALE',updated_at=? WHERE id=?",
          now,
          id,
        );
      for (const p of deleted) this.run("DELETE FROM files WHERE path=?", p);
      for (const f of parsed) {
        this.run(
          "INSERT INTO files VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET merkle_hash=excluded.merkle_hash,updated_at=excluded.updated_at",
          f.path,
          f.merkle_hash,
          now,
        );
        this.run("DELETE FROM symbols WHERE file_path=?", f.path);
        for (const s of f.symbols)
          this.run(
            "INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?)",
            s.id,
            s.file_path,
            s.name,
            s.kind,
            s.signature,
            s.body_hash,
            s.start_line,
            s.end_line,
          );
        for (const [i, c] of f.calls.entries())
          this.run(
            "INSERT INTO symbol_calls VALUES(?,?,?,NULL)",
            hash(`${f.path}:${i}`),
            c.caller_symbol_id,
            c.callee_name,
          );
      }
      // Rebind globally: ambiguity always leaves NULL, including previously unique calls.
      const names = new Map<string, string[]>();
      for (const s of this.all("SELECT * FROM symbols WHERE kind!='file'")) {
        const n = s.name.split(".").at(-1)!;
        names.set(n, [...(names.get(n) ?? []), s.id]);
      }
      for (const c of this.all("SELECT * FROM symbol_calls")) {
        const ids = names.get(c.callee_name) ?? [];
        this.run(
          "UPDATE symbol_calls SET callee_symbol_id=? WHERE id=?",
          ids.length === 1 ? ids[0]! : null,
          c.id,
        );
      }
      return {
        merkle_root: merkleRoot(files),
        files_added: added.length,
        files_modified: modified.length,
        files_deleted: deleted.length,
        symbols_updated: parsed.reduce((n, f) => n + f.symbols.length, 0),
        traces_marked_stale: stale.size,
      };
    });
  }
  private requireTrace(id: string) {
    const t = this.get("SELECT * FROM traces WHERE id=?", id);
    if (!t) throw Error(`Unknown trace: ${id}`);
    return t;
  }
  private link(from: string, to: string, kind: string, type: string) {
    if (kind === "symbol" && !this.get("SELECT id FROM symbols WHERE id=?", to))
      throw Error(`Unknown symbol: ${to}`);
    if (kind === "file" && !this.get("SELECT path FROM files WHERE path=?", to))
      throw Error(`Unknown file: ${to}`);
    if (kind === "trace") this.requireTrace(to);
    this.run(
      "INSERT INTO trace_links VALUES(?,?,?,?,?)",
      newId(),
      from,
      to,
      kind,
      type,
    );
  }
  private insert(t: TraceInput, agent: string, anchor?: string) {
    const id = newId(),
      now = new Date().toISOString();
    this.run(
      "INSERT INTO traces VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      t.trigger_type,
      t.before_state,
      JSON.stringify(t.pivoting_evidence),
      t.updated_conclusion,
      t.remaining_uncertainty,
      t.confidence,
      "ACTIVE",
      anchor ?? null,
      agent,
      now,
      now,
      null,
    );
    const links = [...t.links];
    for (const e of t.pivoting_evidence)
      if (
        (e.kind === "symbol" || e.kind === "file") &&
        !links.some(
          (l) =>
            l.to_id === e.ref &&
            l.to_kind === e.kind &&
            l.link_type === "ANNOTATES",
        )
      )
        links.push({ to_id: e.ref, to_kind: e.kind, link_type: "ANNOTATES" });
    const conflicts = new Set(t.contradicts_trace_ids);
    for (const l of links)
      if (l.to_kind === "trace" && l.link_type === "CONTRADICTS")
        conflicts.add(l.to_id);
    if (
      /instead of|no longer|deprecated|不再|改为|废弃|推翻|冲突/i.test(
        t.updated_conclusion,
      )
    )
      for (const l of links.filter(
        (l) => l.to_kind === "symbol" && l.link_type === "ANNOTATES",
      ))
        for (const old of this.all(
          "SELECT DISTINCT t.id FROM traces t JOIN trace_links l ON t.id=l.from_trace_id WHERE l.to_kind='symbol' AND l.to_id=? AND l.link_type='ANNOTATES' AND t.status IN ('ACTIVE','CONFLICT') AND t.id!=?",
          l.to_id,
          id,
        ))
          conflicts.add(old.id);
    for (const l of links) this.link(id, l.to_id, l.to_kind, l.link_type);
    for (const target of conflicts) {
      this.requireTrace(target);
      if (
        !links.some(
          (l) =>
            l.to_id === target &&
            l.to_kind === "trace" &&
            l.link_type === "CONTRADICTS",
        )
      )
        this.link(id, target, "trace", "CONTRADICTS");
      this.run(
        "UPDATE traces SET status='CONFLICT',updated_at=? WHERE id IN (?,?)",
        now,
        id,
        target,
      );
    }
    return { id, conflicts: conflicts.size };
  }
  recordTraceBatch(traces: unknown[], agent: string, anchor?: string) {
    const inputs = traces.map((t) => traceSchema.parse(t));
    if (!inputs.length) throw Error("Empty batch");
    if (!agent.trim()) throw Error("Empty agent_id");
    return transaction(this.db, () => {
      const results = inputs.map((t) => this.insert(t, agent, anchor));
      return {
        created_ids: results.map((r) => r.id),
        conflicts_detected: results.reduce((n, r) => n + r.conflicts, 0),
        warnings: [],
      };
    });
  }
  verifyOrRefuteTrace(
    id: string,
    verdict: "confirm" | "refute" | "supersede",
    evidence: unknown,
    agent: string,
    replacement?: unknown,
  ) {
    const ev = evidenceSchema.parse(evidence);
    if (!agent.trim()) throw Error("Empty agent_id");
    const repl =
      verdict === "supersede" ? traceSchema.parse(replacement) : undefined;
    return transaction(this.db, () => {
      const old = this.requireTrace(id);
      const now = new Date().toISOString();
      let replacementId: string | undefined;
      if (repl) {
        replacementId = this.insert(
          repl,
          agent,
          old.anchor_commit ?? undefined,
        ).id;
        this.link(replacementId, id, "trace", "SUPERSEDES");
      }
      const confidence =
        verdict === "confirm"
          ? Math.min(1, old.confidence + 0.15)
          : old.confidence;
      const status = verdict === "confirm" ? "ACTIVE" : "REFUTED";
      this.run(
        "UPDATE traces SET status=?,confidence=?,last_verified_at=?,updated_at=?,pivoting_evidence_json=? WHERE id=?",
        status,
        confidence,
        now,
        now,
        JSON.stringify([...JSON.parse(old.pivoting_evidence_json), ...ev]),
        id,
      );
      return {
        trace_id: id,
        status,
        confidence,
        replacement_id: replacementId,
      };
    });
  }
  private publicTrace(
    t: Row,
  ): Row & { id: string; status: string; links: Row[] } {
    const { pivoting_evidence_json, ...rest } = t;
    return {
      ...rest,
      id: String(t.id),
      status: String(t.status),
      pivoting_evidence: JSON.parse(pivoting_evidence_json),
      links: this.all(
        "SELECT to_id,to_kind,link_type FROM trace_links WHERE from_trace_id=?",
        t.id,
      ),
    };
  }
  getContextBudgeted(
    query: string,
    entrySymbols: string[] = [],
    maxTokens = defaults.maxTokens,
  ) {
    if (!Number.isInteger(maxTokens) || maxTokens < 1)
      throw Error("max_tokens must be a positive integer");
    const terms = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    const relevance = (text: string) =>
      terms.reduce((n, t) => n + (text.toLowerCase().includes(t) ? 1 : 0), 0);
    const symbols = this.all("SELECT * FROM symbols")
      .map((s) => ({
        s,
        r:
          relevance(`${s.name} ${s.file_path} ${s.signature}`) +
          (entrySymbols.some((e) => e === s.id || e === s.name) ? 10 : 0),
      }))
      .filter((x) => x.r > 0);
    const ids = new Set(symbols.map((x) => x.s.id));
    const traces = this.all("SELECT * FROM traces")
      .map((t) => {
        const pub = this.publicTrace(t);
        const r =
          relevance(
            `${t.before_state} ${t.updated_conclusion} ${t.remaining_uncertainty}`,
          ) + (pub.links.some((l) => ids.has(l.to_id)) ? 3 : 0);
        const days = Math.max(
          0,
          (Date.now() - Date.parse(t.last_verified_at ?? t.created_at)) /
            86400000,
        );
        const effective = Math.max(
          defaults.confidenceFloor,
          t.confidence * Math.pow(0.5, days / defaults.halfLifeDays),
        );
        const weight = (
          { CONFLICT: 4, ACTIVE: 3, STALE: 2, REFUTED: 0.5 } as Record<
            string,
            number
          >
        )[t.status]!;
        return {
          pub: { ...pub, effective_confidence: effective },
          score:
            r *
            effective *
            weight *
            (/gotcha|invariant/.test(t.trigger_type) ? 1.5 : 1),
          r,
        };
      })
      .filter((x) => x.r > 0);
    const result: {
      used_tokens: number;
      max_tokens: number;
      symbols: Row[];
      traces: Row[];
      warnings: string[];
    } = {
      used_tokens: maxTokens,
      max_tokens: maxTokens,
      symbols: [],
      traces: [],
      warnings: [],
    };
    const size = () => estimateTokens(JSON.stringify(result));
    if (size() > maxTokens)
      throw Error("max_tokens too small for response envelope");
    let symbolCost = 0;
    for (const { s } of symbols.sort(
      (a, b) =>
        b.r / estimateTokens(JSON.stringify(b.s)) -
        a.r / estimateTokens(JSON.stringify(a.s)),
    )) {
      const cost = estimateTokens(JSON.stringify(s));
      if (symbolCost + cost > Math.floor(maxTokens * 0.35)) continue;
      result.symbols.push(s);
      if (size() > maxTokens) result.symbols.pop();
      else symbolCost += cost;
    }
    for (const { pub } of traces.sort(
      (a, b) =>
        b.score / estimateTokens(JSON.stringify(b.pub)) -
        a.score / estimateTokens(JSON.stringify(a.pub)),
    )) {
      const oldWarnings = [...result.warnings];
      result.traces.push(pub);
      if (pub.status === "STALE" || pub.status === "CONFLICT")
        result.warnings.push(`${pub.status}: ${pub.id}`);
      if (size() > maxTokens) {
        result.traces.pop();
        result.warnings = oldWarnings;
      }
    }
    // Include the serialized envelope itself in the enforced budget; stabilize digit count.
    for (let i = 0; i < 5; i++) {
      const n = size();
      if (n === result.used_tokens) break;
      result.used_tokens = n;
    }
    if (size() > maxTokens) throw Error("Budget envelope overflow");
    return result;
  }
  suggestNext(focus?: string, limit = 10) {
    let traces = this.all(
      "SELECT * FROM traces WHERE status IN ('CONFLICT','STALE') OR (status='ACTIVE' AND trim(remaining_uncertainty)!='')",
    );
    if (focus) {
      const ids = this.all(
        "SELECT id FROM symbols WHERE id=? OR name=?",
        focus,
        focus,
      ).map((s) => s.id);
      traces = traces.filter((t) =>
        this.all(
          "SELECT to_id FROM trace_links WHERE from_trace_id=? AND to_kind='symbol'",
          t.id,
        ).some((l) => ids.includes(l.to_id)),
      );
    }
    const order: Record<string, number> = { CONFLICT: 0, STALE: 1, ACTIVE: 2 };
    return {
      nodes: traces
        .sort(
          (a, b) =>
            order[a.status]! - order[b.status]! ||
            a.updated_at.localeCompare(b.updated_at) ||
            a.id.localeCompare(b.id),
        )
        .slice(0, limit)
        .map((t) => this.publicTrace(t)),
    };
  }
}
