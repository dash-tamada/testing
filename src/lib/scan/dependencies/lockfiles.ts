/**
 * Lockfile and manifest parsers. Each returns the resolved packages with the
 * version actually installed, and whether the package is a direct dependency.
 */

export type Ecosystem = "npm" | "PyPI";

export interface Pkg {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  direct: boolean;
  dev: boolean;
  /** True when the version was guessed from a range because no lockfile pins it. */
  fromRange?: boolean;
  /** Packages that resolve to this copy, with the range they ask for (package-lock v2/v3 only). */
  requiredBy?: { name: string; version: string; range: string }[];
}

export interface NpmManifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

function directSets(m: NpmManifest) {
  const prod = new Set([...Object.keys(m.dependencies ?? {}), ...Object.keys(m.optionalDependencies ?? {}), ...Object.keys(m.peerDependencies ?? {})]);
  const dev = new Set(Object.keys(m.devDependencies ?? {}));
  return { prod, dev };
}

/** package-lock.json / npm-shrinkwrap.json, lockfileVersion 1, 2 and 3. */
export function parsePackageLock(text: string, manifest: NpmManifest): Pkg[] {
  const lock = JSON.parse(text);
  const { prod, dev } = directSets(manifest);
  const out: Pkg[] = [];
  if (lock.packages) {
    const byKey = new Map<string, Pkg>();
    for (const [key, v] of Object.entries<Record<string, unknown>>(lock.packages)) {
      if (!key || !key.includes("node_modules/") || !v.version || v.link) continue;
      const name = key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
      const topLevel = key === `node_modules/${name}`;
      out.push({
        ecosystem: "npm",
        name,
        version: String(v.version),
        direct: topLevel && (prod.has(name) || dev.has(name)),
        dev: Boolean(v.dev) || (topLevel && dev.has(name) && !prod.has(name)),
      });
      byKey.set(key, out[out.length - 1]);
    }
    linkParents(lock.packages, byKey);
  } else if (lock.dependencies) {
    const walk = (deps: Record<string, { version: string; dev?: boolean; dependencies?: Record<string, unknown> }>, top: boolean) => {
      for (const [name, v] of Object.entries(deps)) {
        if (!v.version || v.version.startsWith("file:")) continue;
        out.push({ ecosystem: "npm", name, version: v.version, direct: top && (prod.has(name) || dev.has(name)), dev: Boolean(v.dev) });
        if (v.dependencies) walk(v.dependencies as never, false);
      }
    };
    walk(lock.dependencies, true);
  }
  return out;
}

/**
 * Node resolution over package-lock keys: a dependency of "node_modules/a" resolves to
 * "node_modules/a/node_modules/dep" if present, else "node_modules/dep".
 */
function linkParents(packages: Record<string, Record<string, unknown>>, byKey: Map<string, Pkg>) {
  for (const [key, v] of Object.entries(packages)) {
    const parent = byKey.get(key);
    if (!parent) continue;
    const deps = { ...(v.dependencies as Record<string, string>), ...(v.optionalDependencies as Record<string, string>), ...(v.peerDependencies as Record<string, string>) };
    for (const [dep, range] of Object.entries(deps)) {
      let dir = key;
      let child: Pkg | undefined;
      for (;;) {
        child = byKey.get(`${dir ? dir + "/" : ""}node_modules/${dep}`);
        if (child || !dir) break;
        const cut = dir.lastIndexOf("/node_modules/");
        dir = cut === -1 ? "" : dir.slice(0, cut);
      }
      if (child) (child.requiredBy ??= []).push({ name: parent.name, version: parent.version, range: String(range) });
    }
  }
}

/** yarn.lock (classic v1 and Berry). */
export function parseYarnLock(text: string, manifest: NpmManifest): Pkg[] {
  const { prod, dev } = directSets(manifest);
  const out: Pkg[] = [];
  const blocks = text.split(/\n(?=\S)/);
  for (const block of blocks) {
    const header = block.split("\n")[0];
    if (header.startsWith("#") || header.startsWith("__metadata")) continue;
    const first = header.replace(/^"|":?$|:$/g, "").split(/",\s*"?|,\s*/)[0].replace(/^"/, "");
    const at = first.lastIndexOf("@");
    if (at <= 0) continue;
    const name = first.slice(0, at);
    const ver = /\n\s+version:?\s+"?([^"\n]+)"?/.exec(block)?.[1];
    if (!ver || /^0\.0\.0-use\.local/.test(ver)) continue;
    out.push({ ecosystem: "npm", name, version: ver, direct: prod.has(name) || dev.has(name), dev: dev.has(name) && !prod.has(name) });
  }
  return dedupe(out);
}

/** pnpm-lock.yaml v5–v9 (keys like /name/1.2.3, /name@1.2.3, name@1.2.3). */
export function parsePnpmLock(text: string, manifest: NpmManifest): Pkg[] {
  const { prod, dev } = directSets(manifest);
  const out: Pkg[] = [];
  const section = text.split(/\n(?=packages:|snapshots:)/).find((s) => s.startsWith("packages:")) ?? "";
  for (const m of section.matchAll(/^ {2}'?\/?((?:@[^/@\s]+\/)?[^/@\s]+)[/@]([0-9][^:('\s]*)/gm)) {
    const name = m[1];
    out.push({ ecosystem: "npm", name, version: m[2], direct: prod.has(name) || dev.has(name), dev: dev.has(name) && !prod.has(name) });
  }
  return dedupe(out);
}

/** bun.lock (text, JSONC-ish): "name": ["name@1.2.3", ...] */
export function parseBunLock(text: string, manifest: NpmManifest): Pkg[] {
  const { prod, dev } = directSets(manifest);
  const out: Pkg[] = [];
  for (const m of text.matchAll(/"((?:@[^/"]+\/)?[^@"]+)":\s*\[\s*"((?:@[^/"]+\/)?[^@"]+)@([0-9][^"]*)"/g)) {
    out.push({ ecosystem: "npm", name: m[2], version: m[3], direct: prod.has(m[2]) || dev.has(m[2]), dev: dev.has(m[2]) && !prod.has(m[2]) });
  }
  return dedupe(out);
}

/** No lockfile: use the lowest version each range allows. Less precise; marked fromRange. */
export function fromManifestRanges(manifest: NpmManifest): Pkg[] {
  const { dev } = directSets(manifest);
  const all = { ...manifest.devDependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies, ...manifest.dependencies };
  const out: Pkg[] = [];
  for (const [name, range] of Object.entries(all ?? {})) {
    const v = /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(String(range))?.[1] ?? /(\d+)\.(\d+)/.exec(String(range))?.slice(1).join(".") + ".0";
    if (!/^\d+\.\d+\.\d+/.test(v)) continue; // workspace:, git:, file:, *, latest
    out.push({ ecosystem: "npm", name, version: v, direct: true, dev: dev.has(name), fromRange: true });
  }
  return out;
}

const normPy = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");

/** requirements*.txt: only == pins resolve to a version; others are reported as unpinned. */
export function parseRequirements(text: string): { pkgs: Pkg[]; unpinned: string[] } {
  const pkgs: Pkg[] = [];
  const unpinned: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line || line.startsWith("-") || line.includes("://")) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(==|===)\s*([^\s;,]+)/.exec(line);
    if (m) pkgs.push({ ecosystem: "PyPI", name: normPy(m[1]), version: m[3], direct: true, dev: false });
    else {
      const name = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line)?.[1];
      if (name) unpinned.push(normPy(name));
    }
  }
  return { pkgs, unpinned };
}

/** poetry.lock / uv.lock: [[package]] name = "x" version = "y" */
export function parseTomlLock(text: string, direct: Set<string>): Pkg[] {
  const out: Pkg[] = [];
  for (const block of text.split(/\n\[\[package\]\]\n/).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
    const version = /^version\s*=\s*"([^"]+)"/m.exec(block)?.[1];
    if (!name || !version) continue;
    const dev = /^category\s*=\s*"dev"/m.test(block);
    out.push({ ecosystem: "PyPI", name: normPy(name), version, direct: direct.has(normPy(name)), dev });
  }
  return out;
}

export function parsePipfileLock(text: string): Pkg[] {
  const lock = JSON.parse(text);
  const out: Pkg[] = [];
  for (const [section, dev] of [["default", false], ["develop", true]] as const) {
    for (const [name, v] of Object.entries<{ version?: string }>(lock[section] ?? {})) {
      const version = v.version?.replace(/^==/, "");
      if (version) out.push({ ecosystem: "PyPI", name: normPy(name), version, direct: true, dev });
    }
  }
  return out;
}

/** Direct dependency names from pyproject.toml ([project] dependencies or [tool.poetry.dependencies]). */
export function pyprojectDirect(text: string): Set<string> {
  const names = new Set<string>();
  const arr = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(text)?.[1];
  if (arr) for (const m of arr.matchAll(/"([A-Za-z0-9][A-Za-z0-9._-]*)/g)) names.add(normPy(m[1]));
  const poetry = /\[tool\.poetry\.(?:dev-)?dependencies\]([\s\S]*?)(?=\n\[|$)/g;
  for (const sec of text.matchAll(poetry)) {
    for (const m of sec[1].matchAll(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm)) if (m[1] !== "python") names.add(normPy(m[1]));
  }
  return names;
}

function dedupe(pkgs: Pkg[]): Pkg[] {
  const seen = new Map<string, Pkg>();
  for (const p of pkgs) {
    const k = `${p.name}@${p.version}`;
    const prev = seen.get(k);
    if (!prev) seen.set(k, p);
    else {
      prev.direct ||= p.direct;
      prev.dev &&= p.dev;
    }
  }
  return [...seen.values()];
}
