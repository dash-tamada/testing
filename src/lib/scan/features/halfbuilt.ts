/**
 * Half-built features (ARD module 8): buttons with no handler, routes that
 * return mock data, and forms that do not save. Heuristic source scans; each
 * hit carries the file and line so the build prompt can point at it.
 */

export interface HalfBuilt {
  rule: "button-no-handler" | "mock-data-route" | "form-not-saving";
  file: string;
  line: number;
  /** Short masked-safe snippet (UI code, no secrets expected; still scrubbed by the caller). */
  evidence: string;
  /** Stable key within the file (button text, identifier, form handler). */
  key: string;
}

const lineAt = (text: string, idx: number) => text.slice(0, idx).split("\n").length;

/** End index of a JSX opening tag that starts at `start` (handles {...} with > inside). */
function tagEnd(text: string, start: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return i;
  }
  return -1;
}

/** Body of a block starting at the first "{" at or after `from`. */
function blockBody(text: string, from: number): string {
  const open = text.indexOf("{", from);
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

const NOOP_HANDLER = /on(Click|Press)=\{\s*(\(\s*\)\s*=>\s*(\{\s*\}|\{\s*(console\.log|alert)\([^)]*\);?\s*\}|(console\.log|alert)\([^)]*\))|undefined|noop|null)\s*\}/;
const HAS_ACTION = /\bon(Click|Press|MouseDown|PointerDown)=|type=\{?["']submit["']\}?|formAction=|\{\s*\.\.\.\w+\s*\}|asChild|href=|htmlFor=|form=["']/;

function buttonText(text: string, end: number): string {
  const close = text.indexOf("</", end);
  const inner = close > end ? text.slice(end + 1, close) : "";
  return inner.replace(/<[^>]+>|\{[^}]*\}/g, "").replace(/\s+/g, " ").trim().slice(0, 40) || "(icon button)";
}

export function findDeadButtons(file: string, text: string): HalfBuilt[] {
  if (!/\.(t|j)sx$/.test(file) || /(^|\/)(components\/ui|stories?|__tests__)\/|\.(test|spec|stories)\./.test(file)) return [];
  const out: HalfBuilt[] = [];
  const re = /<(button|Button)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = tagEnd(text, m.index);
    if (end < 0) continue;
    const attrs = text.slice(m.index, end);
    if (/\bdisabled\b/.test(attrs)) continue;
    // A button inside a <form> without a type submits the form.
    const before = text.slice(0, m.index);
    const inForm = (before.match(/<form\b/g)?.length ?? 0) > (before.match(/<\/form>/g)?.length ?? 0);
    const noop = NOOP_HANDLER.test(attrs);
    if (!noop && (HAS_ACTION.test(attrs) || (inForm && !/type=["']button["']/.test(attrs)))) continue;
    const label = buttonText(text, end);
    out.push({
      rule: "button-no-handler",
      file,
      line: lineAt(text, m.index),
      evidence: `${noop ? "Handler does nothing" : "No click handler"}: <${m[1]}> "${label}"`,
      key: label,
    });
  }
  return out;
}

const MOCK_IDENT = /\b(const|let|var)\s+((mock|dummy|fake|sample|placeholder|hardcoded|test)[A-Z_]\w*|\w*(Mock|Dummy|Fake|Sample)(Data|Items|Users|Products|Orders|Rows)?\w*)\s*(:[^=]+)?=\s*[[{]/;
const DATA_ACCESS = /(prisma\.|supabase\b|\bdb\.|\.query\(|sql`|knex|mongoose|drizzle|\.from\(|findMany|findUnique|\.select\(|fetch\(|axios|getDoc|collection\()/;
const RETURNS = /(Response\.json|NextResponse\.json|res\.(json|send)\(|return\s+\{|jsonify\(|return\s+\w+)/;

function isRouteFile(file: string, text: string) {
  return (
    /(^|\/)app\/(.+\/)?route\.(t|j)s$/.test(file) ||
    /(^|\/)pages\/api\//.test(file) ||
    /\b(router|app)\.(get|post|put|patch|delete)\(\s*['"`]/.test(text) ||
    /@(app|router)\.(get|post|put|patch|delete)\(/.test(text)
  );
}

export function findMockRoutes(file: string, text: string): HalfBuilt[] {
  if (!/\.(m?[jt]sx?|py)$/.test(file) || /\.(test|spec)\./.test(file) || /(^|\/)(tests?|__tests__|fixtures|mocks?)\//.test(file)) return [];
  if (!isRouteFile(file, text) || DATA_ACCESS.test(text) || !RETURNS.test(text)) return [];
  const m = MOCK_IDENT.exec(text) ?? /\b(lorem ipsum|john doe|jane doe|test@example\.com)\b/i.exec(text);
  if (!m) return [];
  const ident = m[2] ?? m[1];
  return [{ rule: "mock-data-route", file, line: lineAt(text, m.index), evidence: `Returns hard-coded data (${ident}) and never reads a database or API`, key: ident }];
}

const SAVES = /(fetch\(|axios|\bmutate\w*\(|useMutation|\.insert\(|\.update\(|\.upsert\(|\.post\(|\.put\(|\.patch\(|\bapi\.\w+\(|signIn|signUp|router\.push|redirect\(|startTransition|\bsubmit\w*\(|\bsave\w*\(|\bcreate\w*\(|\bsend\w*\(|\bupdate\w*\(|dispatch\()/;

export function findDeadForms(file: string, text: string): HalfBuilt[] {
  if (!/\.(t|j)sx$/.test(file) || /\.(test|spec|stories)\./.test(file)) return [];
  const out: HalfBuilt[] = [];
  const re = /<form\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = tagEnd(text, m.index);
    if (end < 0) continue;
    const attrs = text.slice(m.index, end);
    if (/\baction=/.test(attrs)) continue; // server action or native post
    const at = attrs.indexOf("onSubmit=");
    const handler = at >= 0 ? blockBody(attrs, at).trim() : "";
    if (!handler) continue;
    let body = handler;
    let key = "inline handler";
    const named = /^(?:handleSubmit\(\s*)?([A-Za-z_$][\w$]*)\s*\)?$/.exec(handler);
    if (named) {
      key = named[1];
      const def = new RegExp(`(function\\s+${key}\\s*\\(|(const|let)\\s+${key}\\s*=)`).exec(text);
      if (!def) continue; // defined elsewhere (imported): cannot judge
      body = blockBody(text, def.index);
      if (!body.trim()) body = text.slice(def.index, def.index + 300);
    }
    if (SAVES.test(body)) continue;
    out.push({
      rule: "form-not-saving",
      file,
      line: lineAt(text, m.index),
      evidence: `onSubmit (${key}) never sends the data anywhere: ${body.replace(/\s+/g, " ").trim().slice(0, 90)}`,
      key,
    });
  }
  return out;
}
