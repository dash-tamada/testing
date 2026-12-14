import { audit } from "@/lib/db";
import { claudeMdTaskList } from "@/lib/prompts";
import { getRepo, getScan, scanFindings, scanPrompts } from "@/lib/queries";

/** "Download as CLAUDE.md task list": prompts whose findings are still open. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const scanId = Number((await params).id);
  const scan = getScan(scanId);
  if (!scan) return new Response("Not found", { status: 404 });
  const repo = getRepo(scan.repo_id)!;
  const open = new Set(scanFindings(scanId).filter((f) => f.status === "open" || f.status === "prompt_copied").map((f) => f.id));
  const prompts = scanPrompts(scanId).filter((p) => (JSON.parse(p.finding_ids) as number[]).some((id) => open.has(id)));
  audit("export.claude_md", { scanId });
  return new Response(claudeMdTaskList(repo.full_name, prompts), {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="TESTPILOT-FIXES-${repo.full_name.replace(/[^\w.-]+/g, "_")}.md"`,
    },
  });
}
