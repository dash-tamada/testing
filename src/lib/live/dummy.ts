import { fakerEN_IN, type Faker } from "@faker-js/faker";

/**
 * Dummy data engine (ARD). Reads the shapes an app expects from its own code
 * (zod objects, SQL tables, Prisma models, OpenAPI schemas) and produces valid
 * records plus edge-case and attack inputs. Never touches real data.
 */

export type FieldType = "string" | "email" | "phone" | "url" | "uuid" | "int" | "number" | "boolean" | "date" | "enum" | "password";

export interface Field {
  name: string;
  type: FieldType;
  optional?: boolean;
  options?: string[];
}

export type Shape = { name: string; source: string; fields: Field[] };

// ---------- schema extraction ----------

const ZOD_TYPE: [RegExp, FieldType][] = [
  [/\.email\(/, "email"],
  [/\.url\(/, "url"],
  [/\.uuid\(/, "uuid"],
  [/z\.(coerce\.)?number\(\)[^,}]*\.int\(/, "int"],
  [/z\.(coerce\.)?number\(/, "number"],
  [/z\.(coerce\.)?boolean\(/, "boolean"],
  [/z\.(coerce\.)?date\(|\.datetime\(/, "date"],
  [/z\.enum\(/, "enum"],
];

/** `z.object({ a: z.string().email(), b: z.number().optional() })` -> fields. Nested objects are skipped. */
export function zodShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  const re = /(?:const|let|var)?\s*(\w+)?\s*=?\s*z\.object\(\s*\{/g;
  for (const m of text.matchAll(re)) {
    const start = m.index! + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth; i++) {
      if (text[i] === "{" || text[i] === "(" || text[i] === "[") depth++;
      else if (text[i] === "}" || text[i] === ")" || text[i] === "]") depth--;
    }
    const body = text.slice(start, i - 1);
    const fields: Field[] = [];
    // Split top-level "key: value" pairs.
    let d = 0;
    let cur = "";
    const parts: string[] = [];
    for (const ch of body) {
      if ("{([".includes(ch)) d++;
      if ("})]".includes(ch)) d--;
      if (ch === "," && d === 0) {
        parts.push(cur);
        cur = "";
      } else cur += ch;
    }
    parts.push(cur);
    for (const p of parts) {
      const km = /^\s*["']?(\w+)["']?\s*:\s*([\s\S]+)$/.exec(p);
      if (!km || /z\.object\(/.test(km[2])) continue;
      const def = km[2];
      let type: FieldType = "string";
      for (const [r, t] of ZOD_TYPE) if (r.test(def)) {
        type = t;
        break;
      }
      const options = type === "enum" ? [...(/z\.enum\(\s*\[([^\]]*)\]/.exec(def)?.[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((x) => x[1]) : undefined;
      fields.push({ name: km[1], type, optional: /\.optional\(|\.nullish\(|\.default\(/.test(def), options });
    }
    if (fields.length) out.push({ name: m[1] ?? "object", source: file, fields });
  }
  return out;
}

const SQL_TYPE: [RegExp, FieldType][] = [
  [/uuid/i, "uuid"],
  [/^(int|integer|bigint|smallint|serial|bigserial)/i, "int"],
  [/^(numeric|decimal|real|double|float)/i, "number"],
  [/^bool/i, "boolean"],
  [/^(timestamp|date|time)/i, "date"],
];

/** CREATE TABLE statements -> one shape per table. */
export function sqlShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  for (const m of text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?\w+"?\.)?"?(\w+)"?\s*\(([\s\S]*?)\)\s*;/gi)) {
    const fields: Field[] = [];
    for (const line of m[2].split(/,\s*\n|,(?![^(]*\))/)) {
      const cm = /^\s*"?(\w+)"?\s+([\w ]+?)(\(|\s|$)/.exec(line);
      if (!cm || /^(primary|foreign|unique|constraint|check)$/i.test(cm[1])) continue;
      if (/default|generated|serial/i.test(line) && /^(id|created_at|updated_at)$/i.test(cm[1])) continue;
      let type: FieldType = "string";
      for (const [r, t] of SQL_TYPE) if (r.test(cm[2].trim())) {
        type = t;
        break;
      }
      fields.push({ name: cm[1], type: refine(cm[1], type), optional: !/not\s+null/i.test(line) });
    }
    if (fields.length) out.push({ name: m[1], source: file, fields });
  }
  return out;
}

/** Prisma `model X { field Type? }` -> shapes. Relations are skipped. */
export function prismaShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  for (const m of text.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const fields: Field[] = [];
    for (const line of m[2].split("\n")) {
      const fm = /^\s*(\w+)\s+(String|Int|BigInt|Float|Decimal|Boolean|DateTime|Json)(\??)/.exec(line);
      if (!fm || /@default|@updatedAt|@id/.test(line)) continue;
      const t: FieldType = { String: "string", Int: "int", BigInt: "int", Float: "number", Decimal: "number", Boolean: "boolean", DateTime: "date", Json: "string" }[fm[2]] as FieldType;
      fields.push({ name: fm[1], type: refine(fm[1], t), optional: fm[3] === "?" });
    }
    if (fields.length) out.push({ name: m[1], source: file, fields });
  }
  return out;
}

/** OpenAPI / JSON Schema object -> fields. */
export function jsonSchemaFields(schema: unknown): Field[] {
  const s = schema as { properties?: Record<string, { type?: string; format?: string; enum?: string[] }>; required?: string[] };
  if (!s?.properties) return [];
  return Object.entries(s.properties).map(([name, p]) => {
    let type: FieldType =
      p.enum ? "enum"
      : p.format === "email" ? "email"
      : p.format === "uuid" ? "uuid"
      : p.format === "uri" ? "url"
      : p.format?.startsWith("date") ? "date"
      : p.type === "integer" ? "int"
      : p.type === "number" ? "number"
      : p.type === "boolean" ? "boolean"
      : "string";
    type = refine(name, type);
    return { name, type, optional: !s.required?.includes(name), options: p.enum };
  });
}

/** Column-name hints win over a bare "string" type. */
function refine(name: string, t: FieldType): FieldType {
  if (t !== "string") return t;
  if (/e-?mail/i.test(name)) return "email";
  if (/phone|mobile|whatsapp/i.test(name)) return "phone";
  if (/password|passwd/i.test(name)) return "password";
  if (/(^|_)url$|website|link/i.test(name)) return "url";
  return t;
}

/** Pydantic `class X(BaseModel): name: str` -> shapes (also SQLModel / dataclass-style annotations). */
export function pydanticShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  for (const m of text.matchAll(/class\s+(\w+)\s*\(([^)]*(BaseModel|SQLModel|Schema)[^)]*)\)\s*:\s*\n((?:[ \t]+.*\n?)+)/g)) {
    const fields: Field[] = [];
    for (const line of m[4].split("\n")) {
      const fm = /^[ \t]+(\w+)\s*:\s*([\w.\[\], |]+?)\s*(=.*)?$/.exec(line);
      if (!fm || fm[1].startsWith("_") || fm[1] === "model_config" || fm[1] === "Config") continue;
      const ann = fm[2];
      const base = ann.replace(/Optional\[|\]|\s*\|\s*None/g, "").trim();
      const type: FieldType =
        /EmailStr/.test(base) ? "email"
        : /HttpUrl|AnyUrl/.test(base) ? "url"
        : /UUID/.test(base) ? "uuid"
        : /^int$/.test(base) ? "int"
        : /^(float|Decimal|condecimal)/.test(base) ? "number"
        : /^bool$/.test(base) ? "boolean"
        : /date|datetime/.test(base) ? "date"
        : "string";
      fields.push({ name: fm[1], type: refine(fm[1], type), optional: /Optional\[|\|\s*None/.test(ann) || !!fm[3] });
    }
    if (fields.length) out.push({ name: m[1], source: file, fields });
  }
  return out;
}

/** Drizzle `pgTable("orders", { item: text("item").notNull(), qty: integer("qty") })` -> shapes. */
export function drizzleShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  for (const m of text.matchAll(/(?:pg|mysql|sqlite)Table\(\s*["'](\w+)["']\s*,\s*\{([\s\S]*?)\n?\s*\}\s*[,)]/g)) {
    const fields: Field[] = [];
    for (const fm of m[2].matchAll(/(\w+)\s*:\s*(\w+)\(([^)]*)\)([^,\n]*)/g)) {
      const [, name, fn, , chain] = fm;
      if (/defaultNow|default\(|primaryKey|\$defaultFn|generatedAlways/.test(chain) && /^(id|createdAt|updatedAt|created_at|updated_at)$/.test(name)) continue;
      const type: FieldType = /uuid/.test(fn) ? "uuid" : /int|serial/.test(fn) ? "int" : /numeric|real|double|decimal/.test(fn) ? "number" : /bool/.test(fn) ? "boolean" : /timestamp|date/.test(fn) ? "date" : "string";
      fields.push({ name, type: refine(name, type), optional: !/notNull\(/.test(chain) });
    }
    if (fields.length) out.push({ name: m[1], source: file, fields });
  }
  return out;
}

/** Supabase generated types (database.types.ts): each table's Insert block -> shape. */
export function supabaseTypeShapes(file: string, text: string): Shape[] {
  const out: Shape[] = [];
  for (const m of text.matchAll(/(\w+)\s*:\s*\{\s*Row\s*:\s*\{[\s\S]*?\}\s*Insert\s*:\s*\{([\s\S]*?)\}/g)) {
    const fields: Field[] = [];
    for (const fm of m[2].matchAll(/(\w+)(\??)\s*:\s*([^\n]+)/g)) {
      const [, name, opt, ts] = fm;
      if (opt && /^(id|created_at|updated_at)$/.test(name)) continue;
      const type: FieldType = /number/.test(ts) ? "number" : /boolean/.test(ts) ? "boolean" : "string";
      fields.push({ name, type: refine(name, type), optional: !!opt || /null/.test(ts) });
    }
    if (fields.length) out.push({ name: m[1], source: file, fields });
  }
  return out;
}

/** All shapes declared in a repo. */
export function extractShapes(files: string[], read: (f: string) => string | null): Shape[] {
  const out: Shape[] = [];
  for (const f of files) {
    if (/\.(ts|tsx|js|mjs)$/.test(f)) {
      const t = read(f);
      if (t?.includes("z.object(")) out.push(...zodShapes(f, t));
      if (t && /(pg|mysql|sqlite)Table\(/.test(t)) out.push(...drizzleShapes(f, t));
      if (t && /Insert\s*:\s*\{/.test(t) && /Tables/.test(t)) out.push(...supabaseTypeShapes(f, t));
    } else if (/\.py$/.test(f)) {
      const t = read(f);
      if (t && /BaseModel|SQLModel/.test(t)) out.push(...pydanticShapes(f, t));
    } else if (/\.sql$/.test(f)) {
      const t = read(f);
      if (t) out.push(...sqlShapes(f, t));
    } else if (/\.prisma$/.test(f)) {
      const t = read(f);
      if (t) out.push(...prismaShapes(f, t));
    }
  }
  return out;
}

// ---------- generation ----------

export function makeFaker(seed: number): Faker {
  fakerEN_IN.seed(seed);
  return fakerEN_IN;
}

/** A GST-format string (state code, PAN, entity, Z, check). Format only: not a real registration. */
export function gstLike(f: Faker): string {
  const pan = f.string.alpha({ length: 5, casing: "upper" }) + f.string.numeric(4) + f.string.alpha({ length: 1, casing: "upper" });
  return `${String(f.number.int({ min: 1, max: 37 })).padStart(2, "0")}${pan}1Z${f.string.alphanumeric({ length: 1, casing: "upper" })}`;
}

export function valueFor(field: Pick<Field, "name" | "type" | "options">, f: Faker): unknown {
  const n = field.name.toLowerCase();
  switch (field.type) {
    case "email":
      return `qa.${f.string.alphanumeric(8).toLowerCase()}@testpilot.test`;
    case "phone":
      return `+91 ${f.helpers.arrayElement(["9", "8", "7", "6"])}${f.string.numeric(9)}`;
    case "password":
      return `Tp!${f.string.alphanumeric(12)}`;
    case "url":
      return "https://example.com/testpilot";
    case "uuid":
      return f.string.uuid();
    case "int":
      return /qty|quantity|count/.test(n) ? f.number.int({ min: 1, max: 5 }) : f.number.int({ min: 1, max: 1000 });
    case "number":
      return /price|amount|total|cost/.test(n) ? f.number.float({ min: 10, max: 5000, fractionDigits: 2 }) : f.number.float({ min: 0, max: 100, fractionDigits: 2 });
    case "boolean":
      return f.datatype.boolean();
    case "date":
      return f.date.soon({ days: 30 }).toISOString();
    case "enum":
      return field.options?.length ? f.helpers.arrayElement(field.options) : "test";
  }
  if (/first.?name/.test(n)) return f.person.firstName();
  if (/last.?name|surname/.test(n)) return f.person.lastName();
  if (/name/.test(n) && !/user/.test(n)) return f.person.fullName();
  if (/user.?name|handle|login/.test(n)) return `qa_${f.string.alphanumeric(8).toLowerCase()}`;
  if (/pin.?code|^pin$|zip|postal/.test(n)) return f.string.numeric({ length: 6, allowLeadingZeros: false });
  if (/gst/.test(n)) return gstLike(f);
  if (/city/.test(n)) return f.location.city();
  if (/state/.test(n)) return f.location.state();
  if (/address|street/.test(n)) return f.location.streetAddress();
  if (/otp|code/.test(n)) return f.string.numeric(6);
  if (/title|subject/.test(n)) return f.lorem.sentence({ min: 3, max: 6 });
  if (/desc|message|comment|body|note|content|bio/.test(n)) return f.lorem.paragraph();
  if (/(^|_)id$|Id$/.test(field.name)) return f.string.uuid();
  return f.lorem.words(2);
}

export function validRecord(fields: Field[], f: Faker): Record<string, unknown> {
  return Object.fromEntries(fields.map((x) => [x.name, valueFor(x, f)]));
}

export interface EdgeCase {
  label: string;
  /** "attack" payloads are looked for in responses (SQL errors, reflection). */
  kind: "edge" | "attack";
  value: unknown;
}

export const XSS_MARKER = "<script>tp_xss_7731()</script>";
export const SQLI_PAYLOAD = "' OR '1'='1' --";

/** Edge-case and malicious values (ARD list): sent one field at a time over a valid record. */
export function edgeCases(): EdgeCase[] {
  return [
    { label: "empty string", kind: "edge", value: "" },
    { label: "10k-character text", kind: "edge", value: "x".repeat(10_000) },
    { label: "emoji and Telugu/Hindi text", kind: "edge", value: "నమస్తే नमस्ते 🙏🏽 ✓" },
    { label: "negative number", kind: "edge", value: -1 },
    { label: "huge number", kind: "edge", value: 1e18 },
    { label: "far-future date", kind: "edge", value: "2999-12-31T00:00:00Z" },
    { label: "null", kind: "edge", value: null },
    { label: "object instead of value", kind: "edge", value: { nested: true } },
    { label: "SQL injection", kind: "attack", value: SQLI_PAYLOAD },
    { label: "script injection", kind: "attack", value: XSS_MARKER },
    { label: "NoSQL operator", kind: "attack", value: { $gt: "" } },
    { label: "path traversal", kind: "attack", value: "../../../../etc/passwd" },
    { label: "template injection", kind: "attack", value: "{{7*7}}${7*7}" },
  ];
}

// ---------- files for upload flows ----------

const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

export function sampleFiles(): { name: string; mimeType: string; buffer: Buffer; label: string }[] {
  return [
    { name: "photo.png", mimeType: "image/png", buffer: PNG_1PX, label: "small image" },
    { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("name,phone\nAsha Rao,+91 9876500000\n"), label: "CSV" },
    { name: "doc.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"), label: "PDF" },
    { name: "fake.png", mimeType: "image/png", buffer: Buffer.from("MZ this is not an image"), label: "wrong type" },
    { name: "huge.png", mimeType: "image/png", buffer: Buffer.alloc(11 * 1024 * 1024, 0), label: "11 MB file" },
  ];
}
