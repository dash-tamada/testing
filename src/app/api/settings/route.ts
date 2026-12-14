import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/lib/db";
import { alertText, channels, portfolioDigest, sendEmail, setSetting } from "@/lib/notify";
import { parseBody } from "@/lib/validate";

const Body = z.object({
  alertEmailTo: z.union([z.email(), z.literal("")]),
  alertWhatsappTo: z.union([z.string().regex(/^\+[1-9]\d{6,14}(\s*,\s*\+[1-9]\d{6,14}){0,9}$/, "Use E.164 numbers separated by commas, e.g. +919812345678"), z.literal("")]),
  alertSlack: z.boolean(),
  weeklyEmailTo: z.union([z.email(), z.literal("")]),
  weeklyDay: z.number().int().min(0).max(6),
  weeklyHour: z.number().int().min(0).max(23),
});

export async function PUT(req: Request) {
  const body = await parseBody(req, Body);
  if ("error" in body) return body.error;
  const b = body.data;
  setSetting("alert_email_to", b.alertEmailTo);
  setSetting("alert_whatsapp_to", b.alertWhatsappTo);
  setSetting("alert_slack", b.alertSlack ? "on" : "off");
  setSetting("weekly_email_to", b.weeklyEmailTo);
  setSetting("weekly_day", String(b.weeklyDay));
  setSetting("weekly_hour", String(b.weeklyHour));
  audit("settings.notifications", { email: !!b.alertEmailTo, whatsapp: !!b.alertWhatsappTo, slack: b.alertSlack, weekly: !!b.weeklyEmailTo });
  return NextResponse.json({ ok: true });
}

/** POST {kind:"weekly"} sends the weekly digest now; {kind:"alert"} previews alert text without sending. */
export async function POST(req: Request) {
  const body = await parseBody(req, z.object({ kind: z.enum(["weekly", "alert"]), to: z.email().optional() }));
  if ("error" in body) return body.error;
  if (body.data.kind === "alert") return NextResponse.json({ text: alertText("example/repo", 0, []), channels: channels() });
  const { subject, text } = portfolioDigest();
  if (!body.data.to) return NextResponse.json({ subject, text });
  const ok = await sendEmail(body.data.to, subject, text).catch((e) => {
    throw new Error(String(e));
  });
  audit("weekly.test", { ok });
  return NextResponse.json({ ok, subject, text });
}
