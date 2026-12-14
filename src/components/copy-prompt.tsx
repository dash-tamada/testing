"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** Copies a fix/build prompt and records the copy (audit log, finding status). */
export function CopyPromptButton({ promptId, text, label = "Copy build prompt" }: { promptId: number; text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const router = useRouter();
  return (
    <button
      type="button"
      className="btn text-xs"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
        await fetch(`/api/prompts/${promptId}`, { method: "POST" });
        router.refresh();
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}
