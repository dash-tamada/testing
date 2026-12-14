import type { Severity } from "@/lib/db";

/**
 * Secret patterns. Each rule captures the secret in group 1 (or the whole match
 * when there is no group). `validate` can drop matches (placeholders, public
 * keys) or change severity (e.g. Stripe test vs live keys).
 */
export interface SecretRule {
  id: string;
  title: string;
  provider: string;
  severity: Severity;
  regex: RegExp;
  /** Return null to drop the match, or a severity override. */
  validate?: (secret: string, line: string) => Severity | null | undefined;
  /** Where to rotate it; shown as the manual step in the fix prompt. */
  rotate: string;
}

const PLACEHOLDER = /(your[_-]?|xxx|example|placeholder|changeme|dummy|<[^>]*>|\$\{|process\.env|os\.environ|getenv|\*\*\*|\.\.\.|test[_-]?key|fake|sample|redacted)/i;

export function looksLikePlaceholder(s: string): boolean {
  return PLACEHOLDER.test(s) || /^(.)\1+$/.test(s);
}

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  try {
    const part = jwt.split(".")[1];
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export const SECRET_RULES: SecretRule[] = [
  {
    id: "anthropic-api-key",
    title: "Anthropic API key",
    provider: "Anthropic",
    severity: "critical",
    regex: /\b(sk-ant-[a-z]{3,6}\d{0,2}-[A-Za-z0-9_-]{20,})/g,
    rotate: "Delete the key in the Claude Console (Settings > API keys) and create a new one.",
  },
  {
    id: "openai-api-key",
    title: "OpenAI API key",
    provider: "OpenAI",
    severity: "critical",
    regex: /\b(sk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,})/g,
    rotate: "Revoke the key at platform.openai.com > API keys and create a new one.",
  },
  {
    id: "stripe-secret-key",
    title: "Stripe secret key",
    provider: "Stripe",
    severity: "critical",
    regex: /\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,})/g,
    validate: (s) => (s.includes("_test_") ? "medium" : undefined),
    rotate: "Roll the key in Stripe Dashboard > Developers > API keys.",
  },
  {
    id: "stripe-webhook-secret",
    title: "Stripe webhook signing secret",
    provider: "Stripe",
    severity: "high",
    regex: /\b(whsec_[A-Za-z0-9]{24,})/g,
    rotate: "Roll the signing secret on the webhook endpoint in Stripe Dashboard > Developers > Webhooks.",
  },
  {
    id: "razorpay-key-secret",
    title: "Razorpay key secret",
    provider: "Razorpay",
    severity: "critical",
    regex: /razorpay[\w.]{0,30}secret[\w]*['"]?\s*[:=]\s*['"]([A-Za-z0-9]{20,32})['"]/gi,
    validate: (s) => (looksLikePlaceholder(s) ? null : undefined),
    rotate: "Regenerate the key pair in Razorpay Dashboard > Account & Settings > API keys.",
  },
  {
    id: "razorpay-live-key-id",
    title: "Razorpay live key id committed",
    provider: "Razorpay",
    severity: "low",
    regex: /\b(rzp_live_[A-Za-z0-9]{14,})/g,
    rotate: "Key ids are not secret on their own; make sure the matching key secret is server-only.",
  },
  {
    id: "aws-access-key-id",
    title: "AWS access key id",
    provider: "AWS",
    severity: "critical",
    regex: /\b((?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
    validate: (s) => (s.endsWith("EXAMPLE") ? null : undefined),
    rotate: "Deactivate and delete the access key in IAM > Users > Security credentials; check CloudTrail for use.",
  },
  {
    id: "aws-secret-access-key",
    title: "AWS secret access key",
    provider: "AWS",
    severity: "critical",
    regex: /aws[\w.]{0,20}secret[\w]{0,20}['"]?\s*[:=]\s*['"]([A-Za-z0-9/+=]{40})['"]/gi,
    validate: (s) => (looksLikePlaceholder(s) ? null : undefined),
    rotate: "Deactivate and delete the access key in IAM; check CloudTrail for use.",
  },
  {
    id: "google-api-key",
    title: "Google / YouTube / Firebase API key",
    provider: "Google",
    severity: "high",
    regex: /\b(AIza[0-9A-Za-z_-]{35})\b/g,
    rotate: "Regenerate or restrict the key in Google Cloud Console > APIs & Services > Credentials (HTTP referrer + API restrictions).",
  },
  {
    id: "google-oauth-client-secret",
    title: "Google OAuth client secret",
    provider: "Google",
    severity: "critical",
    regex: /\b(GOCSPX-[A-Za-z0-9_-]{28})\b/g,
    rotate: "Reset the client secret in Google Cloud Console > Credentials > OAuth client.",
  },
  {
    id: "github-token",
    title: "GitHub token",
    provider: "GitHub",
    severity: "critical",
    regex: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
    rotate: "Revoke the token at github.com > Settings > Developer settings > Personal access tokens.",
  },
  {
    id: "supabase-service-role-jwt",
    title: "Supabase service_role key",
    provider: "Supabase",
    severity: "critical",
    regex: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,})\b/g,
    validate: (s) => {
      const p = decodeJwtPayload(s);
      // anon keys are public by design (safe only with RLS); other JWTs are handled elsewhere.
      return p && p.role === "service_role" && p.iss === "supabase" ? undefined : null;
    },
    rotate: "Rotate the JWT secret / service_role key in Supabase Dashboard > Project Settings > API, then redeploy every server that used it.",
  },
  {
    id: "supabase-secret-key",
    title: "Supabase secret API key",
    provider: "Supabase",
    severity: "critical",
    regex: /\b(sb_secret_[A-Za-z0-9_-]{20,})/g,
    rotate: "Delete the secret key in Supabase Dashboard > Project Settings > API keys and create a new one.",
  },
  {
    id: "slack-token",
    title: "Slack token",
    provider: "Slack",
    severity: "high",
    regex: /\b(xox[abposr]-[A-Za-z0-9-]{10,})/g,
    rotate: "Revoke the token in the Slack app's OAuth & Permissions page.",
  },
  {
    id: "slack-webhook",
    title: "Slack incoming webhook URL",
    provider: "Slack",
    severity: "medium",
    regex: /(https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,})/g,
    rotate: "Remove the webhook in the Slack app settings and create a new one.",
  },
  {
    id: "sendgrid-api-key",
    title: "SendGrid API key",
    provider: "SendGrid",
    severity: "critical",
    regex: /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/g,
    rotate: "Delete the key in SendGrid > Settings > API Keys.",
  },
  {
    id: "resend-api-key",
    title: "Resend API key",
    provider: "Resend",
    severity: "high",
    regex: /\b(re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,})\b/g,
    rotate: "Delete the key in Resend > API Keys.",
  },
  {
    id: "twilio-api-key",
    title: "Twilio API key / auth token",
    provider: "Twilio",
    severity: "high",
    regex: /twilio[\w.]{0,20}(?:token|secret|key)[\w]*['"]?\s*[:=]\s*['"]([a-f0-9]{32})['"]/gi,
    rotate: "Rotate the auth token / delete the API key in the Twilio Console.",
  },
  {
    id: "private-key",
    title: "Private key",
    provider: "Crypto",
    severity: "critical",
    regex: /(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----)/g,
    rotate: "Treat the key pair as compromised: generate a new one and revoke the old public key wherever it is trusted.",
  },
  {
    id: "database-url-password",
    title: "Database URL with password",
    provider: "Database",
    severity: "critical",
    regex: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^:\s'"`/]+:([^@\s'"`]+)@[^\s'"`]+)/g,
    validate: (s) => {
      const pw = /:\/\/[^:]+:([^@]+)@/.exec(s)?.[1] ?? "";
      if (looksLikePlaceholder(pw) || /^(password|postgres|root|admin|pass|secret)$/i.test(pw)) return null;
      if (/@(localhost|127\.0\.0\.1|db|postgres|mysql|mongo|redis)[:/]/.test(s)) return "low";
      return undefined;
    },
    rotate: "Change the database user's password and update it in your hosting provider's env settings.",
  },
  {
    id: "hardcoded-app-secret",
    title: "Hard-coded JWT / session secret",
    provider: "App",
    severity: "high",
    regex: /\b(?:JWT_SECRET|NEXTAUTH_SECRET|AUTH_SECRET|SESSION_SECRET|SECRET_KEY|COOKIE_SECRET)['"]?\s*[:=]\s*['"]?([^\s'"`,;]{12,})/g,
    validate: (s) => (looksLikePlaceholder(s) || entropy(s) < 3 ? null : undefined),
    rotate: "Generate a new random secret (openssl rand -base64 32), set it in env, and invalidate existing sessions.",
  },
  {
    id: "generic-api-key",
    title: "Possible hard-coded credential",
    provider: "Generic",
    severity: "medium",
    regex: /\b[\w-]*(?:api[_-]?key|apikey|secret|token|passwd|password)[\w-]*['"]?\s*[:=]\s*['"]([A-Za-z0-9_\-/+=.]{20,})['"]/gi,
    validate: (s) => (looksLikePlaceholder(s) || entropy(s) < 3.6 ? null : undefined),
    rotate: "If this is a real credential, revoke it with its provider and load it from env instead.",
  },
];
