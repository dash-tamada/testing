import type { FindingRow, FixPromptRow, ModuleRunRow } from "@/lib/db";
import type { FeatureReport } from "@/lib/scan/features/module";
import { SeverityBadge } from "@/components/ui";
import { CopyPromptButton } from "@/components/copy-prompt";

const BADGE = {
  present: "bg-good/10 text-good",
  partial: "bg-med/10 text-med",
  missing: "bg-crit/10 text-crit",
} as const;

/** ARD screen "Missing features": checklist with Present / Partial / Missing and a build prompt for each gap. */
export function FeatureChecklist({ run, findings, prompts }: { run: ModuleRunRow | undefined; findings: FindingRow[]; prompts: FixPromptRow[] }) {
  if (!run?.data) return null;
  const r = JSON.parse(run.data) as FeatureReport;
  const promptOf = (f: FindingRow | undefined) => (f ? prompts.find((p) => (JSON.parse(p.finding_ids) as number[]).includes(f.id)) : undefined);
  const expected = r.items.filter((i) => i.importance);
  const other = r.items.filter((i) => !i.importance);
  const count = (s: string) => expected.filter((i) => i.status === s).length;
  const half = findings.filter((f) => f.module === "features" && !/^(missing|partial)-/.test(f.rule_id));

  return (
    <div className="card">
      <div className="flex flex-wrap items-baseline gap-x-3 border-b border-line px-4 py-3">
        <span className="font-semibold">Missing features</span>
        <span className="text-sm text-muted">
          {r.appTypeName} checklist{r.hasAuth ? ", with sign-in" : ""} · {count("present")} present · {count("partial")} partial · {count("missing")} missing
        </span>
      </div>
      <table className="w-full text-sm">
        <tbody className="divide-y divide-line">
          {expected.map((i) => {
            const f = findings.find((x) => x.rule_id === `${i.status}-${i.id}`);
            const p = promptOf(f);
            return (
              <tr key={i.id} className="align-top">
                <td className="w-44 px-4 py-2 font-medium">{i.name}</td>
                <td className="w-24 py-2">
                  <span className={`rounded px-2 py-0.5 text-xs font-medium capitalize ${BADGE[i.status]}`}>{i.status}</span>
                </td>
                <td className="py-2 pr-3 text-muted">
                  {i.note ?? (i.status === "present" ? i.found.join(", ") : i.status === "partial" ? `Has ${i.found.join(", ")}; lacks ${i.lacking.join(", ")}` : `No ${i.lacking.join(" or ")}`)}
                  {i.where.length > 0 && <div className="font-mono text-xs">{i.where.join(" · ")}</div>}
                </td>
                <td className="w-48 py-2 pr-4 text-right">
                  {f && <SeverityBadge severity={f.severity} />} {p && <CopyPromptButton promptId={p.id} text={p.prompt_text} />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {other.length > 0 && (
        <p className="border-t border-line px-4 py-2 text-xs text-muted">
          Not expected for a {r.appTypeName.toLowerCase()}: {other.map((o) => `${o.name} (${o.status})`).join(", ")}.
        </p>
      )}
      {half.length > 0 && (
        <div className="border-t border-line px-4 py-3 text-sm">
          <div className="mb-1 font-medium">Half-built features</div>
          <ul className="space-y-1">
            {half.map((f) => (
              <li key={f.id} className="flex gap-2">
                <SeverityBadge severity={f.severity} />
                <span>{f.title}</span>
                <span className="truncate font-mono text-xs text-muted">{f.file}:{f.line} · {f.evidence}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
