"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { defaultPicked, ModulePicker, type ModuleOption } from "@/components/module-picker";

interface PickRepo {
  installation_id: number | null;
  github_repo_id: number;
  full_name: string;
  owner: string;
  language: string | null;
  default_branch: string;
  pushed_at: string | null;
  private: boolean;
}

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error((data.error ?? res.statusText) + (data.issues ? `: ${data.issues.join("; ")}` : ""));
  return data;
}

export function RepoPicker({ modules }: { modules: ModuleOption[] }) {
  const router = useRouter();
  const [repos, setRepos] = useState<PickRepo[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [lang, setLang] = useState("");
  const [owner, setOwner] = useState("");
  const [sort, setSort] = useState<"pushed" | "name">("pushed");
  const [branch, setBranch] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [picked, setPicked] = useState(defaultPicked(modules));

  useEffect(() => {
    fetch("/api/github/repos")
      .then((r) => r.json())
      .then((d) => {
        setRepos(d.repos);
        setErrors(d.errors ?? []);
      })
      .catch((e) => setErrors([String(e)]));
  }, []);

  const langs = useMemo(() => [...new Set((repos ?? []).map((r) => r.language).filter(Boolean))].sort() as string[], [repos]);
  const owners = useMemo(() => [...new Set((repos ?? []).map((r) => r.owner))].sort(), [repos]);
  const shown = useMemo(() => {
    const list = (repos ?? []).filter(
      (r) => r.full_name.toLowerCase().includes(q.toLowerCase()) && (!lang || r.language === lang) && (!owner || r.owner === owner),
    );
    return list.sort((a, b) => (sort === "name" ? a.full_name.localeCompare(b.full_name) : (b.pushed_at ?? "").localeCompare(a.pushed_at ?? "")));
  }, [repos, q, lang, owner, sort]);

  async function scan(r: PickRepo) {
    setBusy(r.github_repo_id);
    try {
      const { scanId } = await post("/api/repos", {
        source: "github",
        installation_id: r.installation_id,
        github_repo_id: r.github_repo_id,
        full_name: r.full_name,
        language: r.language,
        default_branch: r.default_branch,
        private: r.private,
        branch: branch[r.github_repo_id] || r.default_branch,
        scan: true,
        modules: picked,
      });
      router.push(`/scans/${scanId}`);
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  }

  if (!repos) return <p className="text-sm text-muted">Loading repos…</p>;
  return (
    <div className="space-y-3">
      {errors.map((e) => (
        <p key={e} className="text-sm text-crit">{e}</p>
      ))}
      <ModulePicker options={modules} value={picked} onChange={setPicked} />
      <div className="flex flex-wrap gap-2">
        <input className="input flex-1" placeholder={`Search ${repos.length} repos`} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">All owners</option>
          {owners.map((o) => <option key={o}>{o}</option>)}
        </select>
        <select className="input" value={lang} onChange={(e) => setLang(e.target.value)}>
          <option value="">All languages</option>
          {langs.map((l) => <option key={l}>{l}</option>)}
        </select>
        <select className="input" value={sort} onChange={(e) => setSort(e.target.value as "pushed" | "name")}>
          <option value="pushed">Last push</option>
          <option value="name">Name</option>
        </select>
      </div>
      <div className="divide-y divide-line rounded-lg border border-line">
        {shown.map((r) => (
          <div key={r.github_repo_id} className="flex items-center gap-3 px-3 py-2 text-sm">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">
                {r.full_name}
                <span className="ml-2 rounded border border-line px-1 text-[11px] text-muted">{r.private ? "private" : "public"}</span>
              </div>
              <div className="text-xs text-muted">
                {r.language ?? "—"} · pushed {r.pushed_at ? new Date(r.pushed_at).toLocaleDateString() : "never"}
              </div>
            </div>
            <input
              className="input w-36"
              placeholder={r.default_branch}
              value={branch[r.github_repo_id] ?? ""}
              onChange={(e) => setBranch({ ...branch, [r.github_repo_id]: e.target.value })}
              aria-label="Branch"
            />
            <button className="btn-primary" disabled={busy !== null || !picked.length} onClick={() => scan(r)}>
              {busy === r.github_repo_id ? "Starting…" : "Run scan"}
            </button>
          </div>
        ))}
        {shown.length === 0 && <p className="px-3 py-4 text-sm text-muted">No repos match.</p>}
      </div>
    </div>
  );
}

export function LocalRepoForm({ modules }: { modules: ModuleOption[] }) {
  const router = useRouter();
  const [picked, setPicked] = useState(defaultPicked(modules));
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr("");
        try {
          const { scanId } = await post("/api/repos", { source: "local", path, scan: true, modules: picked });
          router.push(`/scans/${scanId}`);
        } catch (e) {
          setErr(e instanceof Error ? e.message : String(e));
          setBusy(false);
        }
      }}
    >
      <ModulePicker options={modules} value={picked} onChange={setPicked} />
      <div className="flex gap-2">
        <input className="input flex-1 font-mono" placeholder="C:\path\to\repo  or  fixtures/broken-repo" value={path} onChange={(e) => setPath(e.target.value)} />
        <button className="btn-primary" disabled={!path || busy || !picked.length}>{busy ? "Starting…" : "Add & scan"}</button>
      </div>
      {err && <p className="text-sm text-crit">{err}</p>}
    </form>
  );
}
