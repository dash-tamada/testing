import { NextResponse } from "next/server";
import { db, type RepoRow } from "@/lib/db";
import { fixPrAvailability, openFixPr } from "@/lib/fix-pr";
import { fixAvailability, latestFixRun, startFixRun } from "@/lib/fix-run";
import { currentActor } from "@/lib/actor";

const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/gh[pousr]_[A-Za-z0-9]+/g, "gh*_***");

function repoFor(promptId: number): RepoRow | null {
  const r = db()
    .prepare("SELECT r.* FROM fix_prompts p JOIN scans s ON s.id = p.scan_id JOIN repositories r ON r.id = s.repo_id WHERE p.id = ?")
    .get(promptId) as RepoRow | undefined;
  return r ? ({ ...r } as RepoRow) : null;
}

/** The latest "fix with Claude" run for this prompt. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  return NextResponse.json({ run: latestFixRun(id) ?? null });
}

/**
 * Fix with Claude: Claude Code edits a fresh clone, TestPilot pushes a new branch and opens a PR
 * (never the default branch). Falls back to the API-based fix PR when only that is set up.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const repo = repoFor(id);
  if (!repo) return NextResponse.json({ error: "Unknown prompt" }, { status: 404 });
  try {
    const avail = fixAvailability(repo);
    if (avail.ok) return NextResponse.json({ runId: startFixRun(id, await currentActor()) });
    if (repo.fix_prs && fixPrAvailability(repo).ok) return NextResponse.json(await openFixPr(id));
    return NextResponse.json({ error: avail.reason }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: clean(e) }, { status: 400 });
  }
}
