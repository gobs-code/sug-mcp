import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";
import { hash } from "../utils/hashAndTokens.js";
import { defaults, ignored } from "../config.js";
import type { SymbolIndexer, SymbolRow, IndexedFile } from "../types.js";
export class ASTIndexer implements SymbolIndexer {
  index(path: string, text: string): Pick<IndexedFile, "symbols" | "calls"> {
    const symbols: SymbolRow[] = [];
    const calls: IndexedFile["calls"] = [];
    const make = (
      name: string,
      kind: string,
      signature: string,
      body: string,
      start: number,
      end: number,
    ) => {
      const s = {
        id: hash(`${path}:${kind}:${name}`),
        file_path: path,
        name,
        kind,
        signature,
        body_hash: hash(body),
        start_line: start,
        end_line: end,
      };
      symbols.push(s);
      return s;
    };
    const root = make(path, "file", path, text, 1, text.split("\n").length);
    if (/\.[cm]?[jt]sx?$/.test(path)) {
      const sf = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
        extname(path) === ".tsx"
          ? ts.ScriptKind.TSX
          : extname(path) === ".jsx"
            ? ts.ScriptKind.JSX
            : undefined,
      );
      if (
        (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] })
          .parseDiagnostics?.length
      )
        return { symbols, calls };
      const visit = (node: ts.Node, owner: SymbolRow, scope: string) => {
        let current = owner,
          childScope = scope;
        let kind: string | undefined;
        if (ts.isClassDeclaration(node)) kind = "class";
        else if (ts.isFunctionDeclaration(node)) kind = "function";
        else if (
          ts.isMethodDeclaration(node) ||
          ts.isConstructorDeclaration(node)
        )
          kind = "method";
        else if (ts.isInterfaceDeclaration(node)) kind = "interface";
        else if (ts.isTypeAliasDeclaration(node)) kind = "type";
        else if (
          ts.isVariableDeclaration(node) &&
          node.initializer &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer))
        )
          kind = "function";
        if (kind) {
          const named = node as ts.NamedDeclaration;
          const local =
            named.name?.getText(sf) ??
            (ts.isConstructorDeclaration(node)
              ? "constructor"
              : `anonymous@${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
          const name = scope ? `${scope}.${local}` : local;
          const body =
            (node as ts.FunctionDeclaration).body ??
            (ts.isVariableDeclaration(node) ? node.initializer : undefined);
          const full = node.getText(sf);
          current = make(
            name,
            kind,
            body
              ? text.slice(node.getStart(sf), body.getStart(sf)).trim()
              : full,
            body?.getText(sf) ?? full,
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            sf.getLineAndCharacterOfPosition(node.end).line + 1,
          );
          childScope = name;
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const e = node.expression;
          calls.push({
            caller_symbol_id: current.id,
            callee_name: ts.isPropertyAccessExpression(e)
              ? e.name.text
              : e.getText(sf),
          });
        }
        ts.forEachChild(node, (n) => visit(n, current, childScope));
      };
      visit(sf, root, "");
    } else if (path.endsWith(".py")) {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)(?:async\s+)?(def|class)\s+(\w+).*:/.exec(lines[i]!);
        if (m) {
          let end = i + 1;
          while (
            end < lines.length &&
            (!lines[end]!.trim() || lines[end]!.search(/\S/) > m[1]!.length)
          )
            end++;
          make(
            `${m[3]}@${i + 1}`,
            m[2] === "def" ? "function" : "class",
            lines[i]!.trim(),
            lines.slice(i, end).join("\n"),
            i + 1,
            end,
          );
        }
      }
    }
    return { symbols, calls };
  }
}
export function scan(
  repo: string,
): { path: string; merkle_hash: string; read: () => string }[] {
  const result: { path: string; merkle_hash: string; read: () => string }[] =
    [];
  const walk = (relative: string) => {
    for (const e of readdirSync(join(repo, relative), {
      withFileTypes: true,
    }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ignored.has(e.name) || e.isSymbolicLink()) continue;
      const path = relative ? `${relative}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) {
        const absolute = join(repo, path);
        const bytes = readFileSync(absolute);
        const safe =
          bytes.length <= defaults.maxFileBytes && !bytes.includes(0);
        result.push({
          path,
          merkle_hash: hash(bytes),
          read: () => (safe ? bytes.toString("utf8") : ""),
        });
      }
    }
  };
  walk("");
  return result;
}
export const merkleRoot = (
  files: { path: string; merkle_hash: string }[],
): string => {
  let nodes = files.map((f) => hash(JSON.stringify([f.path, f.merkle_hash])));
  if (!nodes.length) return hash("");
  while (nodes.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < nodes.length; i += 2)
      next.push(hash(nodes[i]! + (nodes[i + 1] ?? nodes[i]!)));
    nodes = next;
  }
  return nodes[0]!;
};
