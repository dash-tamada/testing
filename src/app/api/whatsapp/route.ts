import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/lib/db";
import { getSetting } from "@/lib/notify";
import { sendLinked, startWhatsapp, unlinkWhatsapp, whatsappStatus } from "@/lib/whatsapp-link";

export const dynamic = "force-dynamic";

/** Linked-device status (owner only, via middleware). The QR is shown only while linking. */
export async function GET() {
  return NextResponse.json(whatsappStatus());
}

const Body = z.object({ action: z.enum(["link", "unlink", "test"]) });

export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const a = parsed.data.action;
  if (a === "link") {
    audit("whatsapp.link_started", {});
    await startWhatsapp();
  } else if (a === "unlink") {
    await unlinkWhatsapp();
  } else {
    const ok = await sendLinked(getSetting("alert_whatsapp_to"), "TestPilot: test message. WhatsApp alerts are working.");
    if (!ok) return NextResponse.json({ error: "Could not send. Is WhatsApp linked?" }, { status: 400 });
  }
  return NextResponse.json(whatsappStatus());
}
