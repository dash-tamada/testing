import type { Severity } from "@/lib/db";

/**
 * ARD module 8: a feature checklist per app type. Each item is detected from
 * code signals (paths and source text); live signals from the running app are
 * added by the module when a verified target exists.
 */

export type AppType = "saas" | "dashboard" | "content" | "ecommerce" | "internal";
export type ItemStatus = "present" | "partial" | "missing";

export const APP_TYPE_NAMES: Record<AppType, string> = {
  saas: "SaaS",
  dashboard: "Dashboard",
  content: "Content site",
  ecommerce: "E-commerce",
  internal: "Internal tool",
};

/** Keyword evidence for guessing the app type; the highest total wins. */
const TYPE_SIGNALS: Record<AppType, RegExp[]> = {
  ecommerce: [/\b(cart|checkout|razorpay|stripe|product_?id|add ?to ?cart|inventory|shipping|order_?items?)\b/gi],
  saas: [/\b(subscription|billing|pricing ?plan|tenant|organi[sz]ation|workspace|trial|seats?|invite)\b/gi],
  dashboard: [/\b(recharts|chart\.js|chartjs|apexcharts|victory|d3|kpi|metrics?|analytics ?dashboard|widgets?)\b/gi],
  content: [/\b(blog|posts?|articles?|mdx|contentlayer|sanity|contentful|cms|frontmatter|rss)\b/gi],
  internal: [/\b(employees?|internal|backoffice|back-office|admin ?panel|approvals?|timesheets?|crud)\b/gi],
};

export interface Signal {
  label: string;
  /** Matches a repo-relative path. */
  path?: RegExp;
  /** Matches source text. */
  code?: RegExp;
}

export interface ChecklistItem {
  id: string;
  name: string;
  /** Importance per app type; absent = not expected for that type. */
  importance: Partial<Record<AppType, Severity>>;
  /** Only expected when the app has sign-in. */
  needsAuth?: boolean;
  signals: Signal[];
  /** Signals needed for "present"; one or more but fewer is "partial". */
  full: number;
  why: string;
  build: string[];
  doneWhen: string[];
}

/**
 * A page served by a server route rather than a file named after it, e.g. Express
 * app.get('/terms', ...), router.get("/robots.txt", ...), Flask @app.route('/privacy').
 */
function SERVED_ROUTE(paths: string): RegExp {
  return new RegExp(`(?:\\.(?:get|all|route)\\(|@\\w+\\.(?:get|route)\\()\\s*["'\`]/(?:${paths})/?["'\`]`, "i");
}

const ALL = (s: Severity): Record<AppType, Severity> => ({ saas: s, dashboard: s, content: s, ecommerce: s, internal: s });

export const CHECKLIST: ChecklistItem[] = [
  {
    id: "password-reset",
    name: "Password reset",
    importance: ALL("high"),
    needsAuth: true,
    signals: [
      { label: "reset/forgot password page or route", path: /(forgot|reset)[-_]?password/i },
      { label: "reset email call", code: /resetPasswordForEmail|sendPasswordResetEmail|password_?reset|forgotPassword|passwordReset/i },
    ],
    full: 1,
    why: "Users who forget their password cannot get back in, so they open support tickets or leave.",
    build: [
      "Add a 'Forgot password?' link on the sign-in page that opens a page asking for the email.",
      "Send a single-use, time-limited reset link (use the auth provider's reset API if there is one, e.g. supabase.auth.resetPasswordForEmail).",
      "Add the page the link opens, where the user sets a new password; expire the link after use.",
      "Always show the same message whether or not the email exists, so the form cannot be used to find accounts.",
    ],
    doneWhen: ["A test user can request a reset, open the link and sign in with the new password", "Using the same link twice fails"],
  },
  {
    id: "email-verification",
    name: "Email verification",
    importance: { saas: "medium", ecommerce: "medium", dashboard: "low", internal: "low", content: "low" },
    needsAuth: true,
    signals: [{ label: "email confirmation flow", code: /verify[-_]?email|email_?confirmed|emailVerified|email_verified|confirmation[-_]?token|sendEmailVerification|verifyOtp|confirm[-_]?email/i }],
    full: 1,
    why: "Without verification anyone can sign up with someone else's email, and password resets go to addresses nobody checked.",
    build: [
      "Send a verification email on sign-up (or turn on the auth provider's 'confirm email' setting).",
      "Block sensitive actions until the email is confirmed, and show a banner with a 'resend' button.",
    ],
    doneWhen: ["A new test user cannot use the app until the link in the email is opened"],
  },
  {
    id: "roles",
    name: "Roles and permissions",
    importance: { saas: "medium", dashboard: "medium", internal: "medium", ecommerce: "medium" },
    needsAuth: true,
    signals: [
      { label: "role field", code: /\b(role|roles|is_?admin|permissions)\b/i },
      { label: "role checks on actions", code: /(role\s*[!=]==|hasRole\(|isAdmin\(|requireRole|requireAdmin|authorize\(|can\(\s*['"]|checkPermission)/ },
    ],
    full: 2,
    why: "Without roles, every signed-in user can do everything, including admin-only actions.",
    build: [
      "Add a role column (for example user and admin) to the users or profiles table, defaulting to the least access.",
      "Add one helper (requireRole) and call it in every admin route and server action, on the server, not only in the UI.",
      "Hide admin-only navigation for normal users, but rely on the server check.",
    ],
    doneWhen: ["A normal test user gets 403 on every admin route", "An admin test user can still use them"],
  },
  {
    id: "pagination",
    name: "Pagination",
    importance: { saas: "medium", dashboard: "medium", internal: "medium", ecommerce: "medium", content: "low" },
    signals: [
      { label: "paged queries (limit/offset/cursor/range)", code: /\b(limit|offset|cursor|pageSize|page_size|perPage|take:|skip:)\b|\.range\(\s*\w/ },
      { label: "paging controls in the UI", code: /(Pagination|next page|previous page|load ?more|loadMore|hasNextPage|fetchNextPage|infinite)/i },
    ],
    full: 2,
    why: "Lists that load every row get slow and eventually time out as data grows.",
    build: [
      "Page every list endpoint: accept page/limit (or a cursor), cap limit at 100, and return the total or a next cursor.",
      "Add next/previous (or load more) controls to each list screen.",
    ],
    doneWhen: ["No list endpoint returns more than 100 rows at once", "With 10,000 rows seeded, list pages still load in under 1 s"],
  },
  {
    id: "search",
    name: "Search",
    importance: { saas: "medium", dashboard: "low", internal: "medium", ecommerce: "high", content: "medium" },
    signals: [
      { label: "search query on the server", code: /(\bilike\b|textSearch|to_tsvector|\$regex|\$text|contains:\s*\w|search_?query|searchParams\.get\(\s*['"]q['"])/i },
      { label: "search box in the UI", code: /type=["']search["']|placeholder=["'][^"']*search/i },
    ],
    full: 2,
    why: "Users cannot find records once there are more than a screenful.",
    build: [
      "Add a search endpoint (or a q parameter on the list endpoint) using a parameterised ILIKE or full-text index.",
      "Add a search box to the main list screens, debounced, keeping the query in the URL.",
    ],
    doneWhen: ["Searching for a known record returns it", "Search input with quotes or % does not error"],
  },
  {
    id: "empty-states",
    name: "Empty states",
    importance: { saas: "low", dashboard: "low", internal: "low", ecommerce: "low" },
    signals: [{ label: "empty-list messages", code: /(no (results|items|orders|data|records|products|matches)\b|nothing (here|yet)|EmptyState|\.length\s*===\s*0\s*\?)/i }],
    full: 1,
    why: "New users see blank screens and assume the app is broken.",
    build: ["Give every list and dashboard widget an empty state: one line saying what goes there and a button to add the first item."],
    doneWhen: ["A brand-new test user sees a helpful message on every list screen"],
  },
  {
    id: "loading-states",
    name: "Loading states",
    importance: ALL("low"),
    signals: [
      { label: "loading UI", path: /(^|\/)loading\.(t|j)sx$/ },
      { label: "loading indicators", code: /(isLoading|isPending|Skeleton|Spinner|<Suspense|aria-busy|loading \?)/ },
    ],
    full: 1,
    why: "Without loading feedback users click twice or think the page froze.",
    build: ["Show a skeleton or spinner while data loads, and disable submit buttons while a request is in flight."],
    doneWhen: ["On a throttled connection every data screen shows a loading indicator"],
  },
  {
    id: "error-pages",
    name: "Error pages",
    importance: ALL("medium"),
    signals: [{ label: "error boundary or error page", path: /(^|\/)(error|global-error)\.(t|j)sx$|pages\/_error|pages\/500/ }, { label: "ErrorBoundary component", code: /ErrorBoundary|componentDidCatch/ }],
    full: 1,
    why: "An unexpected error shows a blank page or a raw stack trace instead of a way back.",
    build: ["Add an app-wide error page (Next.js: app/error.tsx and app/global-error.tsx) with a retry button and a link home; log the error server-side."],
    doneWhen: ["Throwing in a page shows the error page, not a blank screen or stack trace"],
  },
  {
    id: "not-found-page",
    name: "404 page",
    importance: ALL("low"),
    signals: [
      {
        label: "custom 404 page",
        path: /(^|\/)not-found\.(t|j)sx$|pages\/404\./,
        // Server-rendered: res.status(404).type('html').send(...), .render(...), or res.status(404).send(notFound...)
        code: /\.status\(404\)\s*\.(?:type\(\s*["'`]html["'`]\s*\)|render\(|sendFile\()|\.status\(404\)[^;\n]*\bnotFound\w*\(/,
      },
      { label: "notFound() calls", code: /\bnotFound\(\)/ },
    ],
    full: 1,
    why: "Mistyped and stale links land on a bare default page with no way back.",
    build: ["Add a 404 page with search or a link home, and make sure unknown URLs return status 404 (not 200)."],
    doneWhen: ["An unknown URL shows the custom page with HTTP status 404"],
  },
  {
    id: "audit-log",
    name: "Audit log",
    importance: { saas: "medium", internal: "medium", dashboard: "low", ecommerce: "low" },
    signals: [{ label: "audit/activity log", code: /(audit[_-]?logs?|auditLog|activity[_-]?logs?|activityLog|event_log)/i }],
    full: 1,
    why: "When data changes unexpectedly there is no record of who did what.",
    build: [
      "Add an audit_log table (actor, action, target, before/after summary, time).",
      "Write to it from every create/update/delete and every role or permission change, on the server.",
      "Add an admin-only page that lists recent entries with filters.",
    ],
    doneWhen: ["Editing a record as a test user adds an audit entry naming that user"],
  },
  {
    id: "export",
    name: "Data export",
    importance: { saas: "medium", dashboard: "medium", internal: "medium" },
    signals: [{ label: "CSV/Excel/PDF export", code: /(text\/csv|exportTo\w+|export(Csv|CSV|Pdf|PDF|Excel)|\bxlsx\b|papaparse|json2csv|download=)/ }],
    full: 1,
    why: "Users cannot get their data out for reports or audits, and admins pull it by hand.",
    build: ["Add an Export CSV button to the main tables that streams the current filtered rows from a server route, with the user's permissions applied."],
    doneWhen: ["Exporting a filtered table downloads a CSV with exactly those rows"],
  },
  {
    id: "backups",
    name: "Backups",
    importance: { saas: "medium", ecommerce: "medium", internal: "medium", dashboard: "low" },
    signals: [{ label: "backup job or documented restore", code: /(pg_dump|mysqldump|mongodump|\bbackups?\b|point[-_ ]in[-_ ]time|\bPITR\b|snapshot)/i }],
    full: 1,
    why: "A bad migration or deleted table cannot be recovered.",
    build: [
      "Turn on daily backups with point-in-time recovery in the database host (Supabase: Database > Backups).",
      "Document the restore steps in the README and test a restore into a scratch database.",
    ],
    doneWhen: ["The README has restore steps and a restore was tested this month"],
  },
  {
    id: "analytics",
    name: "Analytics",
    importance: { content: "low", ecommerce: "low", saas: "low" },
    signals: [{ label: "analytics script", code: /(gtag\(|googletagmanager|plausible|posthog|mixpanel|segment\.com|@vercel\/analytics|umami|amplitude)/i }],
    full: 1,
    why: "There is no way to see which pages and features people use.",
    build: ["Add privacy-friendly analytics (Plausible, PostHog or Vercel Analytics), loaded only after cookie consent where required."],
    doneWhen: ["A page view from a test browser shows up in the analytics dashboard"],
  },
  {
    id: "seo-meta",
    name: "SEO meta tags",
    importance: { content: "medium", ecommerce: "medium", saas: "low" },
    signals: [
      { label: "page titles and descriptions", code: /(export const metadata|generateMetadata|<meta\s+name=["']description|og:title|next-seo|openGraph:)/ },
      { label: "robots.txt or sitemap", path: /(^|\/)(robots|sitemap)\.(txt|xml|ts|js)$/, code: SERVED_ROUTE("robots\\.txt|sitemap\\.xml") },
    ],
    full: 2,
    why: "Search engines and link previews show generic or empty titles.",
    build: [
      "Give every public page a unique title, meta description and Open Graph tags (Next.js: export metadata or generateMetadata).",
      "Add robots.txt and a sitemap listing the public pages.",
    ],
    doneWhen: ["Every public page has a unique <title> and meta description", "/robots.txt and /sitemap.xml return 200"],
  },
  {
    id: "terms-privacy",
    name: "Terms and privacy pages",
    importance: { ecommerce: "high", saas: "medium", content: "low" },
    signals: [
      { label: "terms page", path: /(^|\/)(terms|tos|terms-of-service|terms-and-conditions)(\/|\.|$)/i, code: SERVED_ROUTE("terms|tos|terms-of-service|terms-and-conditions") },
      { label: "privacy page", path: /(^|\/)(privacy|privacy-policy)(\/|\.|$)/i, code: SERVED_ROUTE("privacy|privacy-policy") },
    ],
    full: 2,
    why: "Taking payments or personal data without terms and a privacy policy breaks payment-gateway rules and data-protection law (DPDP Act, GDPR).",
    build: ["Add /terms and /privacy pages (refund and shipping policy too for e-commerce) and link them from the footer and the sign-up and checkout pages."],
    doneWhen: ["The footer links to /terms and /privacy and both return 200"],
  },
  {
    id: "settings",
    name: "Account settings",
    importance: { saas: "low", dashboard: "low", internal: "low", ecommerce: "low" },
    needsAuth: true,
    signals: [
      {
        label: "settings or profile page",
        path: /(^|\/)(settings|preferences|account|profile)(\/|\.|$)/i,
        // Single-file or server-rendered apps: a "My Profile" / "Account settings" screen, or a change-password endpoint.
        code: /["'`>]\s*(?:My Profile|Account Settings|Profile Settings)\s*["'`<]|["'`][\w/-]*\/change-?password["'`]/i,
      },
    ],
    full: 1,
    why: "Users cannot change their name, email, password or notification choices themselves.",
    build: ["Add a settings page where users update their profile, change password, manage notifications and delete their account."],
    doneWhen: ["A test user can change their display name and it persists"],
  },
  {
    id: "notifications",
    name: "Notifications",
    importance: { saas: "low", ecommerce: "low", dashboard: "low" },
    signals: [{ label: "email or in-app notifications", code: /(notification|toast\(|sonner|react-hot-toast|sendEmail|resend\.emails|nodemailer|web-?push|twilio)/i }],
    full: 1,
    why: "Users are not told when something they care about happens (an order ships, a teammate invites them).",
    build: ["Send transactional emails for key events (order placed, invite, password changed) and show in-app toasts for actions."],
    doneWhen: ["Placing a test order sends a confirmation email to the mail catcher"],
  },
];

export const AUTH_SIGNAL = /(signIn|signin|sign_in|login|log_in|signInWith|next-auth|@clerk|passport\.|supabase\.auth|firebase\/auth|jwt\.sign|getSession|useSession)/i;

export function detectAppType(corpus: string, paths: string[]): { type: AppType; scores: Record<AppType, number> } {
  const text = corpus + "\n" + paths.join("\n");
  const scores = {} as Record<AppType, number>;
  for (const [t, res] of Object.entries(TYPE_SIGNALS) as [AppType, RegExp[]][]) {
    scores[t] = res.reduce((n, re) => n + Math.min(40, (text.match(re) ?? []).length), 0);
  }
  const type = (Object.keys(scores) as AppType[]).sort((a, b) => scores[b] - scores[a])[0];
  return { type: scores[type] > 0 ? type : "saas", scores };
}

export interface ItemResult {
  id: string;
  name: string;
  status: ItemStatus;
  /** Severity if this is a gap; null when the item is not expected for this app type. */
  importance: Severity | null;
  found: string[];
  lacking: string[];
  /** Where the strongest evidence was seen (file path or "live: ..."). */
  where: string[];
  note?: string;
}

/** Evaluate one item against the repo. corpusByFile: lowercase not applied; regexes carry their own flags. */
export function evaluate(item: ChecklistItem, appType: AppType, hasAuth: boolean, files: string[], read: (f: string) => string | null): ItemResult {
  const found: string[] = [];
  const lacking: string[] = [];
  const where: string[] = [];
  for (const s of item.signals) {
    let hit: string | null = null;
    if (s.path) hit = files.find((f) => s.path!.test(f)) ?? null;
    if (!hit && s.code) {
      for (const f of files) {
        const t = read(f);
        if (t && s.code.test(t)) {
          hit = f;
          break;
        }
      }
    }
    if (hit) {
      found.push(s.label);
      where.push(hit);
    } else lacking.push(s.label);
  }
  const expected = item.importance[appType] && (!item.needsAuth || hasAuth) ? item.importance[appType]! : null;
  const status: ItemStatus = found.length >= item.full ? "present" : found.length > 0 ? "partial" : "missing";
  return { id: item.id, name: item.name, status, importance: expected, found, lacking, where: [...new Set(where)].slice(0, 3) };
}
