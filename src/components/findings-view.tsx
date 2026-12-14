"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { FindingRow, FixPromptRow } from "@/lib/db";
import { SeverityBadge } from "@/components/ui";
import { FixWithClaude } from "@/components/fix-with-claude";

const STATUS_LABEL: Record<FindingRow["status"], string> = {
  open: "Open",
  prompt_copied: "Prompt copied",
  fixed: "Fixed / rotated",
  ignored: "Ignored",
};

export function FindingsView({
  scanId,
  findings,
  prompts,
  modules,
  fix = { ok: false },
}: {
  fix?: { ok: boolean; reason?: string };
  scanId: number;
  findings: FindingRow[];
  prompts: FixPromptRow[];
  modules: { id: string; name: string }[];
}) {
  const [mod, setMod] = useState("");
  const router = useRouter();
  const [sev, setSev] = useState("");
  const [status, setStatus] = useState("active");
  const [q, setQ] = useState("");
  // Open on the first prompt Claude can fix; a git-history secret is fixed by rotating the key instead.
  const firstFor = (m: string) => {
    const list = prompts.filter((p) => !m || p.module === m);
    return (list.find((p) => !historySecret(p)) ?? list[0])?.id ?? null;
  };
  const [selected, setSelected] = useState<number | null>(() => firstFor(""));
  const [copied, setCopied] = useState<string | null>(null);

  const promptFor = useMemo(() => {
    const m = new Map<number, FixPromptRow>();
    for (const p of prompts) for (const id of JSON.parse(p.finding_ids) as number[]) m.set(id, p);
    return m;
  }, [prompts]);

  const shown = findings.filter(
    (f) =>
      (!sev || f.severity === sev) &&
      (!mod || f.module === mod) &&
      (status === "all" || (status === "active" ? f.status === "open" || f.status === "prompt_copied" : f.status === status)) &&
      (!q || `${f.title} ${f.file} ${f.rule_id}`.toLowerCase().includes(q.toLowerCase())),
  );
  const prompt = prompts.find((p) => p.id === selected) ?? null;

  async function copy(text: string, label: string, ids: number[]) {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(null), 1500);
    await Promise.all(ids.map((id) => fetch(`/api/prompts/${id}`, { method: "POST" })));
    router.refresh();
  }

  async function setFindingStatus(id: number, s: string) {
    await fetch(`/api/findings/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: s }) });
    router.refresh();
  }

  const critical = prompts.filter((p) => p.severity === "critical");

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_440px]">
      <div className="card min-w-0">
        <div className="flex flex-wrap gap-2 border-b border-line p-3">
          <input className="input flex-1" placeholder="Filter by title, file or rule" value={q} onChange={(e) => setQ(e.target.value)} />
          <select
            className="input"
            value={mod}
            onChange={(e) => {
              setMod(e.target.value);
              setSelected(firstFor(e.target.value));
            }}
          >
            <option value="">All modules</option>
            {modules.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
          <select className="input" value={sev} onChange={(e) => setSev(e.target.value)}>
            <option value="">All severities</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="active">Open + prompt copied</option>
            <option value="open">Open</option>
            <option value="prompt_copied">Prompt copied</option>
            <option value="fixed">Fixed / rotated</option>
            <option value="ignored">Ignored</option>
            <option value="all">All</option>
          </select>
        </div>
        <ul className="divide-y divide-line">
          {shown.map((f) => {
            const p = promptFor.get(f.id);
            return (
              <li
                key={f.id}
                className={`cursor-pointer px-4 py-3 text-sm hover:bg-stone-50 ${p && p.id === selected ? "bg-accent/5" : ""}`}
                onClick={() => p && setSelected(p.id)}
              >
                <div className="flex items-center gap-2">
                  <SeverityBadge severity={f.severity} />
                  <span className="flex-1 font-medium">{f.title}</span>
                  <select
                    className="rounded border border-line bg-white px-1 py-0.5 text-xs"
                    value={f.status}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setFindingStatus(f.id, e.target.value)}
                  >
                    {Object.entries(STATUS_LABEL).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </div>
                <div className="mt-1 font-mono text-xs text-muted">
                  <span className="mr-2 rounded bg-stone-100 px-1 font-sans">{modules.find((m) => m.id === f.module)?.name ?? f.module}</span>
                  {f.file ?? "repo"}
                  {f.line ? `:${f.line}` : ""}
                  {f.in_history_only ? ` · in history (${f.commit_sha?.slice(0, 7)})` : ""}
                </div>
                <div className="mt-1 truncate rounded bg-stone-50 px-2 py-1 font-mono text-xs">{f.evidence}</div>
              </li>
            );
          })}
          {shown.length === 0 && <li className="px-4 py-8 text-center text-sm text-muted">Nothing here. 🎉</li>}
        </ul>
      </div>

      <aside className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <button
            className="btn"
            disabled={!critical.length}
            onClick={() => copy(critical.map((p) => p.prompt_text).join("\n\n---\n\n"), "critical", critical.map((p) => p.id))}
          >
            {copied === "critical" ? "Copied ✓" : `Copy all critical (${critical.length})`}
          </button>
          <a className="btn" href={`/api/scans/${scanId}/claude-md`}>Download CLAUDE.md task list</a>
        </div>
        <div className="card">
          <div className="flex gap-1 overflow-x-auto border-b border-line p-2">
            {prompts.filter((p) => !mod || p.module === mod).map((p) => (
              <button
                key={p.id}
                onClick={() => setSelected(p.id)}
                className={`shrink-0 rounded-md px-2 py-1 text-xs ${p.id === selected ? "bg-accent text-white" : "hover:bg-stone-100"}`}
                title={p.title}
              >
                {p.severity[0].toUpperCase()} · {p.title.length > 26 ? p.title.slice(0, 26) + "…" : p.title}
              </button>
            ))}
          </div>
          {prompt ? (
            <div className="space-y-2 p-3">
              <div className="flex items-center gap-2 text-xs text-muted">
                <SeverityBadge severity={prompt.severity} />
                <span>{prompt.source === "claude" ? "Written by Claude" : "Template"}</span>
                {prompt.copied_at && <span>· copied</span>}
                <button className="btn-primary ml-auto" onClick={() => copy(prompt.prompt_text, `p${prompt.id}`, [prompt.id])}>
                  {copied === `p${prompt.id}` ? "Copied ✓" : "Copy prompt"}
                </button>
              </div>
              {!historySecret(prompt) ? (
                <FixWithClaude key={prompt.id} promptId={prompt.id} prUrl={prompt.pr_url} fix={fix} />
              ) : (
                <p className="text-xs text-muted">A secret in git history is fixed by rotating it, not by a code change, so there is no Claude fix for this one. Pick another prompt above to fix it with Claude.</p>
              )}
              <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-lg bg-stone-50 p-3 font-mono text-xs leading-relaxed">{prompt.prompt_text}</pre>
            </div>
          ) : (
            <p className="p-4 text-sm text-muted">No fix prompts for this scan.</p>
          )}
        </div>
      </aside>
    </div>
  );
}

function historySecret(p: FixPromptRow) {
  return p.module === "secrets" && /history/i.test(p.title);
}
