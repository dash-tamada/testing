/** Export buttons for a finished scan (ARD: PDF/HTML report, CSV of findings). */
export function ReportActions({ scanId }: { scanId: number }) {
  const href = (f: string) => `/api/scans/${scanId}/export?format=${f}`;
  return (
    <div className="flex flex-wrap gap-2 text-sm">
      <a className="btn" href={href("pdf")}>PDF report</a>
      <a className="btn" href={href("html")}>HTML report</a>
      <a className="btn" href={href("csv")}>Findings CSV</a>
    </div>
  );
}
