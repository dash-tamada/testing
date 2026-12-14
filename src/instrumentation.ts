/** Next.js startup hook: background services that live as long as the server (Node runtime only). */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startMailCatcher } = await import("@/lib/mail/catcher");
    startMailCatcher();
    const { startScheduler } = await import("@/lib/schedule");
    startScheduler();
    const { resumeWhatsapp } = await import("@/lib/whatsapp-link");
    resumeWhatsapp();
  }
}
