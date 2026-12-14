import { redirect } from "next/navigation";
import { authEnabled, oauthEnabled } from "@/lib/auth/session";
import { codesEnabled } from "@/lib/auth/team";
import { LoginForms } from "@/components/login-forms";

const ERRORS: Record<string, string> = {
  state: "The sign-in link expired. Try again.",
  cancelled: "Sign-in was cancelled.",
  github: "GitHub did not confirm the sign-in. Try again.",
  "not-invited": "Your GitHub account is not a member of this TestPilot. Ask an owner to add your GitHub username.",
};

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (!authEnabled()) redirect("/");
  const { error } = await searchParams;
  return (
    <div className="mx-auto mt-16 max-w-sm space-y-4 text-center">
      <h1 className="text-2xl font-semibold">Sign in to TestPilot</h1>
      {error && <p className="card border-crit/40 p-3 text-sm text-crit">{ERRORS[error] ?? "Sign-in failed."}</p>}
      {codesEnabled() ? (
        <LoginForms github={oauthEnabled()} />
      ) : (
        <a className="btn-primary inline-block" href="/api/auth/github">Sign in with GitHub</a>
      )}
      <p className="text-sm text-muted">Owners also confirm a code from an authenticator app.</p>
    </div>
  );
}
