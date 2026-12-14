import ts from "typescript";
import path from "node:path";
import type { ModuleContext } from "@/lib/scan/types";

/** Parsed view of one JS/TS file: functions, imports, exports. */
export interface FileInfo {
  file: string;
  lines: number;
  functions: { name: string; line: number; length: number }[];
  imports: { spec: string; names: string[]; line: number; typeOnly: boolean }[];
  exports: { name: string; line: number }[];
}

export const JS_TS = /\.(m?[jt]sx?|cjs)$/;

function scriptKind(file: string) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(m?js|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function fnName(node: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const p = node.parent;
    if (ts.isVariableDeclaration(p)) return p.name.getText();
    if (ts.isPropertyAssignment(p)) return p.name.getText();
    if (ts.isExportAssignment(p)) return "default export";
    if (ts.isCallExpression(p)) {
      // useEffect(() => ...), app.get("/x", (req, res) => ...)
      const callee = p.expression.getText().split("(")[0].slice(0, 40);
      const route = p.arguments.find((a) => ts.isStringLiteral(a));
      return `${callee}(${route ? (route as ts.StringLiteral).text : "…"}) callback`;
    }
  }
  return null;
}

export function parseFile(file: string, text: string): FileInfo {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const info: FileInfo = { file, lines: sf.getLineAndCharacterOfPosition(sf.end).line + 1, functions: [], imports: [], exports: [] };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      const name = fnName(node);
      if (name) {
        const start = lineOf(node.getStart(sf));
        info.functions.push({ name, line: start, length: lineOf(node.end) - start + 1 });
      }
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name) names.push("default");
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) names.push("*");
        else for (const el of clause.namedBindings.elements) names.push((el.propertyName ?? el.name).getText());
      }
      info.imports.push({ spec: node.moduleSpecifier.text, names, line: lineOf(node.getStart(sf)), typeOnly: Boolean(clause?.isTypeOnly) });
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      // Re-exports count as a use of the source module.
      const names = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.map((e) => (e.propertyName ?? e.name).getText()) : ["*"];
      info.imports.push({ spec: node.moduleSpecifier.text, names, line: lineOf(node.getStart(sf)), typeOnly: node.isTypeOnly });
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression.getText();
      if (callee === "require" || node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        info.imports.push({ spec: (node.arguments[0] as ts.StringLiteral).text, names: ["*"], line: lineOf(node.getStart(sf)), typeOnly: false });
      }
    }
    // Exported declarations at top level.
    if (node.parent === sf) {
      const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
      const exported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const isDefault = mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (exported) {
        if (isDefault) info.exports.push({ name: "default", line: lineOf(node.getStart(sf)) });
        else if (ts.isVariableStatement(node)) {
          for (const d of node.declarationList.declarations) info.exports.push({ name: d.name.getText(), line: lineOf(d.getStart(sf)) });
        } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
          info.exports.push({ name: node.name.getText(), line: lineOf(node.getStart(sf)) });
        }
      }
      if (ts.isExportAssignment(node)) info.exports.push({ name: "default", line: lineOf(node.getStart(sf)) });
      if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const e of node.exportClause.elements) info.exports.push({ name: e.name.getText(), line: lineOf(e.getStart(sf)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return info;
}

/** Resolves relative and tsconfig-alias imports to repo files. */
export function makeResolver(ctx: ModuleContext) {
  const fileSet = new Set(ctx.files);
  const aliases: { prefix: string; targets: string[] }[] = [];
  for (const cfg of ctx.files.filter((f) => /(^|\/)(tsconfig|jsconfig)\.json$/.test(f))) {
    const parsed = ts.parseConfigFileTextToJson(cfg, ctx.read(cfg) ?? "{}").config ?? {};
    const dir = path.posix.dirname(cfg) === "." ? "" : path.posix.dirname(cfg);
    const baseUrl = path.posix.join(dir, parsed.compilerOptions?.baseUrl ?? ".");
    for (const [k, v] of Object.entries<string[]>(parsed.compilerOptions?.paths ?? {})) {
      aliases.push({ prefix: k.replace(/\*$/, ""), targets: v.map((t) => path.posix.join(baseUrl, t.replace(/\*$/, ""))) });
    }
  }
  const EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
  const tryFile = (base: string) => {
    const clean = path.posix.normalize(base).replace(/^\.\//, "");
    for (const e of EXT) {
      // "./x.js" in TS source often means ./x.ts
      const c = clean + e;
      if (fileSet.has(c)) return c;
      const swapped = clean.replace(/\.js$/, ".ts");
      if (e === "" && fileSet.has(swapped)) return swapped;
    }
    return null;
  };
  return (from: string, spec: string): string | null => {
    if (spec.startsWith(".")) return tryFile(path.posix.join(path.posix.dirname(from), spec));
    for (const a of aliases) {
      if (spec.startsWith(a.prefix)) {
        for (const t of a.targets) {
          const r = tryFile(t + spec.slice(a.prefix.length));
          if (r) return r;
        }
      }
    }
    return null;
  };
}

/** Tarjan's strongly connected components; returns cycles (components with more than one file). */
export function findCycles(edges: Map<string, Set<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const out: string[][] = [];
  const strong = (v: string) => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) out.push(comp.sort());
    }
  };
  for (const v of edges.keys()) if (!idx.has(v)) strong(v);
  return out;
}
