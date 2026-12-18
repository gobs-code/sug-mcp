import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export function openDatabase(repo: string): DatabaseSync {
  mkdirSync(join(repo, ".sug"), { recursive: true });
  writeFileSync(join(repo, ".sug", ".gitignore"), "graph.db*\n");
  const db = new DatabaseSync(join(repo, ".sug", "graph.db"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,merkle_hash TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS symbols(id TEXT PRIMARY KEY,file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,name TEXT NOT NULL,kind TEXT NOT NULL,signature TEXT NOT NULL,body_hash TEXT NOT NULL,start_line INTEGER,end_line INTEGER);
 CREATE TABLE IF NOT EXISTS symbol_calls(id TEXT PRIMARY KEY,caller_symbol_id TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,callee_name TEXT NOT NULL,callee_symbol_id TEXT REFERENCES symbols(id) ON DELETE SET NULL);
 CREATE TABLE IF NOT EXISTS traces(id TEXT PRIMARY KEY,trigger_type TEXT NOT NULL,before_state TEXT NOT NULL,pivoting_evidence_json TEXT NOT NULL,updated_conclusion TEXT NOT NULL,remaining_uncertainty TEXT NOT NULL,confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),status TEXT NOT NULL CHECK(status IN ('ACTIVE','STALE','REFUTED','CONFLICT')),anchor_commit TEXT,agent_id TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_verified_at TEXT);
 CREATE TABLE IF NOT EXISTS trace_links(id TEXT PRIMARY KEY,from_trace_id TEXT NOT NULL REFERENCES traces(id) ON DELETE CASCADE,to_id TEXT NOT NULL,to_kind TEXT NOT NULL CHECK(to_kind IN ('symbol','file','trace')),link_type TEXT NOT NULL CHECK(link_type IN ('ANNOTATES','SUPPORTS','CONTRADICTS','SUPERSEDES','DERIVED_FROM')));
 CREATE INDEX IF NOT EXISTS links_target ON trace_links(to_id,to_kind,link_type);
 CREATE INDEX IF NOT EXISTS calls_target ON symbol_calls(callee_symbol_id);`);
  return db;
}
export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
