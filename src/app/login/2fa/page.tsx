import { redirect } from "next/navigation";
import { currentSession, storePendingTotp, totpSecretFor, userById } from "@/lib/auth/users";
import { newTotpSecret, otpauthUri } from "@/lib/auth/totp";
import { TotpForm } from "@/components/totp-form";
import QRCode from "qrcode";

export const dynamic = "force-dynamic";

export default async function TwoFactor() {
  const s = await currentSession();
  if (!s) redirect("/login");
  if (s.mfa) redirect("/");
  const u = userById(s.uid);
  if (!u) redirect("/login");
  let secret = totpSecretFor(u);
  const setup = !u.totp_enabled;
  if (setup && !secret) {
    secret = newTotpSecret();
    storePendingTotp(u.id, secret);
  }
  return (
    <div className="mx-auto mt-12 max-w-md space-y-4">
      <h1 className="text-2xl font-semibold">{setup ? "Set up two-factor sign-in" : "Two-factor code"}</h1>
      {setup ? (
        <div className="card space-y-2 p-4 text-sm">
          <p>Owners must use an authenticator app (1Password, Google Authenticator, Authy). Add this key, then enter the 6-digit code it shows.</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img alt="Scan with your authenticator app" className="mx-auto h-44 w-44" src={await QRCode.toDataURL(otpauthUri(secret!, u.login), { margin: 1, width: 352 })} />
          <p className="font-mono text-base tracking-wider select-all">{secret!.match(/.{1,4}/g)!.join(" ")}</p>
          <p className="break-all text-xs text-muted">
            Or open on your phone: <a className="underline" href={otpauthUri(secret!, u.login)}>{otpauthUri(secret!, u.login).slice(0, 60)}…</a>
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted">Enter the code from your authenticator app for {u.login}.</p>
      )}
      <TotpForm />
    </div>
  );
}
