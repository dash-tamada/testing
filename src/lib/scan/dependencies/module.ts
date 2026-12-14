import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";
import { fingerprint } from "@/lib/mask";
import { SEVERITY_ORDER } from "@/lib/score";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";
import {
  fromManifestRanges,
  parseBunLock,
  parsePackageLock,
  parsePipfileLock,
  parsePnpmLock,
  parseRequirements,
  parseTomlLock,
  parseYarnLock,
  pyprojectDirect,
  type NpmManifest,
  type Pkg,
} from "./lockfiles";
import { cmpVersion, moduleFormat, npmVersionDoc, osvLookup, pool, registryMeta, satisfiesSimple } from "./registry";

const ABANDONED_DAYS = 730;
const COPYLEFT = /\b(A?GPL|SSPL|EUPL|OSL|CC-BY-NC)/i;
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

interface Project {
  dir: string; // repo-relative, "" for root
  kind: "npm" | "python";
  lockfile: string | null; // repo-relative
  manifestFile: string;
  pkgs: Pkg[];
  manifest?: NpmManifest;
  unpinned?: string[];
}

function finding(
  ruleId: string,
  severity: Severity,
  title: string,
  file: string | null,
  evidence: string,
  key: string,
  meta: Record<string, string>,
): RawFinding {
  return {
    module: "dependencies",
    ruleId,
    severity,
    title,
    file,
    line: null,
    commit: null,
    inHistoryOnly: false,
    evidence: evidence.slice(0, 300),
    fingerprint: fingerprint("dependencies", ruleId, file, key),
    meta,
  };
}

/**
 * Warnings for forcing a fixed version under the packages that require this copy: an ESM-only fix
 * required by CommonJS code installs cleanly and then crashes at runtime, and a fix outside the
 * parent's own range is untested with it.
 */
export async function overrideWarnings(pkg: Pkg, fixed: string): Promise<string[]> {
  if (pkg.ecosystem !== "npm" || pkg.direct || !pkg.requiredBy?.length) return [];
  const parents = [...new Map(pkg.requiredBy.map((r) => [`${r.name}@${r.version}`, r])).values()].slice(0, 5);
  const fixedDoc = await npmVersionDoc(pkg.name, fixed);
  const fixedEsm = fixedDoc ? moduleFormat(fixedDoc) === "esm-only" : false;
  const out: string[] = [];
  for (const parent of parents) {
    const parentDoc = fixedEsm ? await npmVersionDoc(parent.name, parent.version) : null;
    if (fixedEsm && parentDoc && moduleFormat(parentDoc) === "cjs") {
      out.push(
        `Careful: ${pkg.name} ${fixed} is ESM-only (it cannot be loaded with require()), but ${parent.name}@${parent.version}, which pulls it in, is CommonJS and loads it with require(). ` +
          `Forcing ${fixed} with an override can install cleanly and then crash at runtime. Prefer upgrading ${parent.name} (or the package that depends on it) to a release that uses the fixed version. ` +
          `If none fits, patch ${parent.name} with patch-package so it accepts the ESM default export (const m = require("${pkg.name}"); const fn = m.default || m;) and test that code path, or stop and report why the fix is not safe.`,
      );
    } else if (satisfiesSimple(fixed, parent.range) === false) {
      out.push(
        `${parent.name}@${parent.version} asks for ${pkg.name} ${parent.range}, which does not include ${fixed}. An override puts it outside what ${parent.name} was built and tested with: check the ${pkg.name} changelog for breaking changes and exercise the code that uses ${parent.name} after the change.`,
      );
    }
  }
  return out;
}

const lower = (s: Severity): Severity => SEVERITY_ORDER[Math.min(SEVERITY_ORDER.indexOf(s) + 1, 3)];
const join = (dir: string, f: string) => (dir ? `${dir}/${f}` : f);

function discover(ctx: ModuleContext): Project[] {
  const projects: Project[] = [];
  const exists = (rel: string) => fs.existsSync(path.join(ctx.root, rel));
  const readAny = (rel: string) => {
    try {
      return fs.readFileSync(path.join(ctx.root, rel), "utf8");
    } catch {
      return null;
    }
  };

  for (const manifestFile of ctx.files.filter((f) => f === "package.json" || f.endsWith("/package.json"))) {
    const dir = path.posix.dirname(manifestFile) === "." ? "" : path.posix.dirname(manifestFile);
    let manifest: NpmManifest;
    try {
      manifest = JSON.parse(ctx.read(manifestFile) ?? "{}");
    } catch {
      continue;
    }
    const parsers: [string, (t: string, m: NpmManifest) => Pkg[]][] = [
      ["package-lock.json", parsePackageLock],
      ["npm-shrinkwrap.json", parsePackageLock],
      ["pnpm-lock.yaml", parsePnpmLock],
      ["yarn.lock", parseYarnLock],
      ["bun.lock", parseBunLock],
    ];
    let lockfile: string | null = null;
    let pkgs: Pkg[] = [];
    // A workspace member may rely on the root lockfile.
    for (const base of [dir, ""]) {
      for (const [name, parse] of parsers) {
        const rel = join(base, name);
        if (!exists(rel)) continue;
        try {
          pkgs = parse(readAny(rel) ?? "", manifest);
          lockfile = rel;
        } catch {
          /* unreadable lockfile: fall through */
        }
        if (lockfile) break;
      }
      if (lockfile || !dir) break;
    }
    if (!lockfile) pkgs = fromManifestRanges(manifest);
    if (lockfile && dir && !lockfile.startsWith(dir + "/")) pkgs = []; // root lockfile already scanned as the root project
    projects.push({ dir, kind: "npm", lockfile: lockfile ?? (exists(join(dir, "bun.lockb")) ? join(dir, "bun.lockb") : null), manifestFile, pkgs, manifest });
  }

  const pyDirs = new Set(
    ctx.files
      .filter((f) => /(^|\/)(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/.test(f))
      .map((f) => (path.posix.dirname(f) === "." ? "" : path.posix.dirname(f))),
  );
  for (const dir of pyDirs) {
    const direct = pyprojectDirect(readAny(join(dir, "pyproject.toml")) ?? "");
    let pkgs: Pkg[] = [];
    let lockfile: string | null = null;
    let unpinned: string[] = [];
    for (const lf of ["poetry.lock", "uv.lock"]) {
      if (exists(join(dir, lf))) {
        pkgs = parseTomlLock(readAny(join(dir, lf)) ?? "", direct);
        lockfile = join(dir, lf);
        break;
      }
    }
    if (!lockfile && exists(join(dir, "Pipfile.lock"))) {
      try {
        pkgs = parsePipfileLock(readAny(join(dir, "Pipfile.lock")) ?? "{}");
        lockfile = join(dir, "Pipfile.lock");
      } catch {
        /* ignore */
      }
    }
    const reqFiles = ctx.files.filter((f) => path.posix.dirname(f) === (dir || ".") && /requirements[\w.-]*\.txt$/.test(path.posix.basename(f)));
    if (!lockfile) {
      for (const rf of reqFiles) {
        const r = parseRequirements(ctx.read(rf) ?? "");
        pkgs.push(...r.pkgs);
        unpinned.push(...r.unpinned);
      }
      // A fully pinned requirements file works as a lockfile.
      if (reqFiles.length && pkgs.length && !unpinned.length) lockfile = reqFiles[0];
    }
    const manifestFile = reqFiles[0] ?? (exists(join(dir, "pyproject.toml")) ? join(dir, "pyproject.toml") : join(dir, "Pipfile"));
    unpinned = [...new Set(unpinned)];
    projects.push({ dir, kind: "python", lockfile, manifestFile, pkgs, unpinned });
  }
  return projects;
}

/** Bare imports in JS/TS files that no package.json in scope declares. */
function undeclaredImports(ctx: ModuleContext, projects: Project[]): RawFinding[] {
  const npm = projects.filter((p) => p.kind === "npm");
  if (!npm.length) return [];
  const root = npm.find((p) => p.dir === "");
  const workspaceNames = new Set(npm.map((p) => p.manifest?.name).filter(Boolean) as string[]);
  const aliases = tsconfigAliases(ctx);
  const out: RawFinding[] = [];
  const reported = new Set<string>();
  const IMPORT = /(?:^|[^\w.])(?:import|export)\s+(?!type\b)(?:[\w*{}\s,$]+\s+from\s+)?["']([^"'\n]+)["']|(?:require|import)\(\s*["']([^"'\n]+)["']\s*\)/g;

  for (const file of ctx.files.filter((f) => /\.(m?[jt]sx?|cjs)$/.test(f) && !/(^|\/)(scripts|test|tests|__tests__|e2e|fixtures)\//.test(f) && !/\.(test|spec|config)\./.test(f) && !f.endsWith(".d.ts"))) {
    // Nearest package.json above the file.
    const owner = npm.filter((p) => p.dir === "" || file.startsWith(p.dir + "/")).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!owner?.manifest) continue;
    const declared = new Set([
      ...Object.keys({ ...owner.manifest.dependencies, ...owner.manifest.devDependencies, ...owner.manifest.peerDependencies, ...owner.manifest.optionalDependencies }),
      ...Object.keys({ ...root?.manifest?.dependencies, ...root?.manifest?.devDependencies }),
      ...workspaceNames,
    ]);
    const text = ctx.read(file);
    if (!text) continue;
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2];
      if (!spec || /^[./]/.test(spec) || spec.includes(":") || BUILTINS.has(spec.split("/")[0]) || BUILTINS.has(spec)) continue;
      if (aliases.some((a) => spec === a || spec.startsWith(a + "/")) || /^[@~#]\//.test(spec) || spec.startsWith("$")) continue;
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (declared.has(name) || declared.has(`@types/${name}`) || reported.has(`${owner.dir}:${name}`)) continue;
      reported.add(`${owner.dir}:${name}`);
      out.push(
        finding("dep-undeclared", "medium", `"${name}" is imported but not declared in package.json`, file, `${file} imports "${spec}"`, `${owner.dir}:${name}`, {
          pkg: name,
          why: "The import works only because the package happens to be installed (hoisted from another dependency or installed globally). A clean install or a deploy can break.",
          fix: `Add it to ${owner.manifestFile}: npm install ${name} (or remove the import if it is unused).`,
        }),
      );
    }
  }
  return out;
}

function tsconfigAliases(ctx: ModuleContext): string[] {
  const out: string[] = [];
  for (const f of ctx.files.filter((f) => /(^|\/)(ts|js)config(\.[\w-]+)?\.json$/.test(f))) {
    const text = ctx.read(f) ?? "";
    const paths = /"paths"\s*:\s*\{([\s\S]*?)\}/.exec(text)?.[1] ?? "";
    for (const m of paths.matchAll(/"([^"]+)"\s*:/g)) out.push(m[1].replace(/\/?\*$/, ""));
  }
  return out.filter(Boolean);
}

export async function runDependencies(ctx: ModuleContext): Promise<RawFinding[]> {
  ctx.stage("Reading manifests and lockfiles");
  const projects = discover(ctx);
  const out: RawFinding[] = [];

  for (const p of projects) {
    const hasDeps = p.kind === "npm" ? Object.keys({ ...p.manifest?.dependencies, ...p.manifest?.devDependencies }).length > 0 : p.pkgs.length + (p.unpinned?.length ?? 0) > 0;
    if (!p.lockfile && hasDeps) {
      out.push(
        finding("lockfile-missing", "medium", `No lockfile for ${p.manifestFile}`, p.manifestFile, `${p.manifestFile} has dependencies but no lockfile is committed`, p.dir, {
          why: "Without a lockfile every install can resolve different versions, so builds are not reproducible and a compromised new release is picked up automatically.",
          fix: p.kind === "npm" ? "Run npm install (or pnpm/yarn install) and commit the generated lockfile." : "Pin exact versions (pip freeze > requirements.txt), or use poetry/uv and commit the lockfile.",
        }),
      );
    }
    if (p.unpinned?.length) {
      out.push(
        finding("dep-unpinned", "low", `${p.unpinned.length} Python packages without a pinned version`, p.manifestFile, p.unpinned.slice(0, 12).join(", "), p.dir, {
          why: "Unpinned requirements install whatever is newest, so builds drift and vulnerability checks cannot know what runs in production.",
          fix: "Pin each package with == (pip freeze), or move to poetry/uv with a committed lockfile.",
        }),
      );
    }
  }

  out.push(...undeclaredImports(ctx, projects));

  if (!ctx.online) return out;

  const all = projects.flatMap((p) => p.pkgs.map((pkg) => ({ pkg, p })));
  if (all.length) {
    ctx.stage(`Checking ${all.length} packages against OSV`);
    const vulns = await osvLookup(all.map((a) => a.pkg));
    for (const { pkg, p } of all) {
      const list = vulns.get(pkg);
      if (!list?.length) continue;
      let sev = list.map((v) => v.severity).sort((a, b) => SEVERITY_ORDER.indexOf(a) - SEVERITY_ORDER.indexOf(b))[0];
      if (pkg.dev) sev = lower(sev);
      const fixes = list.map((v) => v.fixed).filter(Boolean) as string[];
      const fixedIn = fixes.sort(cmpVersion).at(-1) ?? null; // highest fix clears every listed advisory
      const ids = list.map((v) => v.aliases.find((a) => a.startsWith("CVE-")) ?? v.id);
      const via = pkg.requiredBy?.length ? ` (required by ${[...new Set(pkg.requiredBy.map((r) => `${r.name}@${r.version}`))].slice(0, 3).join(", ")})` : "";
      const warnings = fixedIn ? await overrideWarnings(pkg, fixedIn) : [];
      out.push(
        finding(
          "dep-vulnerable",
          sev,
          `${pkg.name}@${pkg.version}: ${list.length} known ${list.length === 1 ? "vulnerability" : "vulnerabilities"}`,
          p.lockfile ?? p.manifestFile,
          list
            .slice(0, 4)
            .map((v, i) => `${ids[i]} (${v.severity}) ${v.summary}`)
            .join(" | ") + (list.length > 4 ? ` | +${list.length - 4} more` : ""),
          `${p.dir}:${pkg.ecosystem}:${pkg.name}`,
          {
            pkg: pkg.name,
            version: pkg.version,
            fixed: fixedIn ?? "no fixed release yet",
            ids: ids.join(", "),
            scope: `${pkg.direct ? "direct" : "transitive"}${pkg.dev ? ", dev only" : ""}${pkg.fromRange ? ", version taken from the package.json range (no lockfile)" : ""}`,
            ecosystem: pkg.ecosystem,
            ...(via ? { requiredBy: via.slice(2, -1) } : {}),
            ...(warnings.length ? { warning: warnings.join(" ") } : {}),
            why: `${pkg.name} ${pkg.version} is affected by ${ids.join(", ")}.`,
            fix: fixedIn
              ? pkg.direct
                ? `Upgrade ${pkg.name} to ${fixedIn} or later.`
                : `${pkg.name} is a transitive dependency${via}: upgrade the direct dependency that pulls it in, or add an override/resolution for ${pkg.name}@>=${fixedIn}.`
              : `No fixed release yet: check whether the vulnerable code path is used, or replace ${pkg.name}.`,
          },
        ),
      );
    }
  }

  const direct = [...new Map(all.filter((a) => a.pkg.direct).map((a) => [`${a.pkg.ecosystem}:${a.pkg.name}`, a])).values()].slice(0, 250);
  if (direct.length) {
    ctx.stage(`Checking ${direct.length} direct packages for license and maintenance`);
    const metas = await pool(direct, 8, (a) => registryMeta(a.pkg.ecosystem, a.pkg.name));
    direct.forEach(({ pkg, p }, i) => {
      const m = metas[i];
      if (!m) return; // private or unpublished package
      const file = p.manifestFile;
      const key = `${p.dir}:${pkg.name}`;
      if (m.deprecated) {
        out.push(
          finding("dep-deprecated", "medium", `${pkg.name} is deprecated`, file, `${pkg.name}: ${m.deprecated}`, key, {
            pkg: pkg.name,
            why: `The maintainers deprecated ${pkg.name}: ${m.deprecated}`,
            fix: `Replace ${pkg.name} with the alternative its maintainers recommend.`,
          }),
        );
      } else if (m.lastPublish && Date.now() - Date.parse(m.lastPublish) > ABANDONED_DAYS * 864e5) {
        out.push(
          finding("dep-abandoned", "low", `${pkg.name} looks unmaintained`, file, `${pkg.name}: no release since ${m.lastPublish.slice(0, 10)}`, key, {
            pkg: pkg.name,
            why: `${pkg.name} has had no release in over two years, so future vulnerabilities may never be fixed.`,
            fix: `Check whether ${pkg.name} is still needed; if so, look for a maintained alternative.`,
          }),
        );
      }
      if (!pkg.dev && m.license && COPYLEFT.test(m.license)) {
        out.push(
          finding("dep-license", "medium", `${pkg.name} uses a copyleft license (${m.license})`, file, `${pkg.name}: ${m.license}`, key, {
            pkg: pkg.name,
            why: `${m.license} can require you to publish your own source code when you distribute or host the app.`,
            fix: `Confirm the license is acceptable for this project, or replace ${pkg.name} with a permissively licensed package.`,
          }),
        );
      } else if (!pkg.dev && !m.license) {
        out.push(
          finding("dep-license", "low", `${pkg.name} has no declared license`, file, `${pkg.name}: no license field`, key, {
            pkg: pkg.name,
            why: "Without a license you have no legal permission to use the code.",
            fix: `Check the ${pkg.name} repository for a license, or replace it.`,
          }),
        );
      }
    });
  }
  return out;
}

export const dependenciesModule: ScanModule = {
  id: "dependencies",
  name: "Dependencies",
  description: "Known CVEs (OSV), deprecated and abandoned packages, license risks, missing lockfiles, undeclared imports",
  run: runDependencies,
};
