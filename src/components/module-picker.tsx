"use client";

export interface ModuleOption {
  id: string;
  name: string;
  description: string;
  needsTarget?: boolean;
  defaultOn?: boolean;
}

/** Ticked by default: every default-on module that can run (live ones need a verified URL). */
export function defaultPicked(options: ModuleOption[], liveReady = false): string[] {
  return options.filter((m) => m.defaultOn !== false && (!m.needsTarget || liveReady)).map((m) => m.id);
}

export function ModulePicker({
  options,
  value,
  onChange,
  liveReady = false,
}: {
  options: ModuleOption[];
  value: string[];
  onChange: (v: string[]) => void;
  liveReady?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((m) => {
        const blocked = m.needsTarget && !liveReady;
        const on = value.includes(m.id) && !blocked;
        return (
          <label
            key={m.id}
            title={blocked ? `${m.description}\n\nNeeds a verified target URL (set it on the repo page).` : m.description}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-sm ${blocked ? "cursor-not-allowed border-dashed border-line text-muted opacity-60" : "cursor-pointer"} ${on ? "border-accent bg-accent/5" : "border-line text-muted"}`}
          >
            <input
              type="checkbox"
              className="accent-[var(--color-accent)]"
              checked={on}
              disabled={blocked}
              onChange={() => onChange(on ? value.filter((v) => v !== m.id) : [...value, m.id])}
            />
            {m.name}
            {m.needsTarget && <span className="rounded bg-stone-100 px-1 text-[10px] uppercase tracking-wide text-muted">live</span>}
          </label>
        );
      })}
    </div>
  );
}
