import "./globals.css";
import Link from "next/link";
import type { Metadata } from "next";
import { currentSession } from "@/lib/auth/users";
import { pendingPushCount } from "@/lib/push-gate";

export const metadata: Metadata = { title: "TestPilot", description: "Automated QA and security for every repo" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="border-b border-line bg-white">
          <nav className="mx-auto flex max-w-6xl items-center gap-6 px-6 py-3 text-sm">
            <Link href="/" className="flex items-center gap-2 font-semibold">
              <span className="grid h-6 w-6 place-items-center rounded-md bg-accent text-xs text-white">TP</span>
              TestPilot
            </Link>
            <Link href="/" className="text-muted hover:text-ink">Portfolio</Link>
            <Link href="/repos" className="text-muted hover:text-ink">Repos</Link>
            <PushesLink />
            <Link href="/settings" className="text-muted hover:text-ink">Settings</Link>
            <SignedIn />
          </nav>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-8">{children}</main>
      </body>
    </html>
  );
}

function PushesLink() {
  let n = 0;
  try {
    n = pendingPushCount();
  } catch {
    n = 0;
  }
  return (
    <Link href="/pushes" className="flex items-center gap-1.5 text-muted hover:text-ink">
      Pushes
      {n > 0 && <span className="rounded-full bg-high px-1.5 text-xs font-semibold text-white" title={`${n} push${n === 1 ? "" : "es"} waiting for approval`}>{n}</span>}
    </Link>
  );
}

async function SignedIn() {
  const s = await currentSession();
  if (!s) return null;
  return (
    <form action="/api/auth/logout" method="post" className="ml-auto flex items-center gap-3 text-muted">
      <span>{s.login} · {s.role}</span>
      <button className="hover:text-ink">Sign out</button>
    </form>
  );
}
