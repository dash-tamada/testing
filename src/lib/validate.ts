import { z } from "zod";
import { NextResponse } from "next/server";
import { MODULE_IDS } from "@/lib/scan/modules";

export const ModuleList = z.array(z.enum(MODULE_IDS as [string, ...string[]])).optional();

export const StartScanBody = z.object({
  repoId: z.coerce.number().int().positive(),
  branch: z.string().max(255).regex(/^[\w./-]+$/).nullish(),
  modules: ModuleList,
  showBrowser: z.boolean().optional(),
  securityUnverified: z.boolean().optional(),
});

export const AddRepoBody = z.discriminatedUnion("source", [
  z.object({ source: z.literal("local"), path: z.string().min(1).max(1000), scan: z.boolean().optional(), modules: ModuleList }),
  z.object({
    source: z.literal("github"),
    installation_id: z.number().int().positive().nullish(),
    github_repo_id: z.number().int().positive(),
    full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    language: z.string().nullish(),
    default_branch: z.string().max(255).nullish(),
    private: z.boolean().optional(),
    branch: z.string().max(255).regex(/^[\w./-]+$/).nullish(),
    scan: z.boolean().optional(),
    modules: ModuleList,
  }),
]);

export const TargetBody = z.object({
  repoId: z.number().int().positive(),
  url: z.string().min(1).max(2000),
  isProduction: z.boolean().default(false),
  allowLoad: z.boolean().default(false),
  loadProfile: z.enum(["smoke", "load", "stress", "spike", "soak"]).default("stress"),
  loadPeak: z.number().int().min(1).max(200).default(20),
  volumeRows: z.number().int().min(0).max(1_000_000).default(0),
  browsers: z.array(z.enum(["chromium", "firefox", "webkit"])).min(1).default(["chromium"]),
});

export const RepoIdBody = z.object({ repoId: z.number().int().positive() });

const credBase = { repoId: z.number().int().positive(), label: z.string().min(1).max(60), role: z.enum(["user", "admin", "disabled"]) };
export const CredentialBody = z.discriminatedUnion("kind", [
  z.object({ ...credBase, kind: z.literal("form"), username: z.string().min(1).max(200), password: z.string().min(1).max(500) }),
  z.object({ ...credBase, kind: z.literal("header"), name: z.string().regex(/^[A-Za-z0-9-]{1,64}$/), value: z.string().min(1).max(4000) }),
]);

export const FindingStatusBody = z.object({ status: z.enum(["open", "prompt_copied", "fixed", "ignored"]) });

/** Parse a JSON body against a schema; returns the data or a 400 response. */
export async function parseBody<T extends z.ZodType>(req: Request, schema: T): Promise<{ data: z.infer<T> } | { error: NextResponse }> {
  const json = await req.json().catch(() => null);
  const r = schema.safeParse(json);
  if (!r.success) return { error: NextResponse.json({ error: "Invalid request", issues: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { status: 400 }) };
  return { data: r.data };
}
