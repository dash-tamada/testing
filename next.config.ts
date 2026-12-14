import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The TypeScript compiler and Playwright are loaded from node_modules at runtime, not bundled.
  serverExternalPackages: ["typescript", "playwright", "playwright-core", "@axe-core/playwright", "nodemailer", "@whiskeysockets/baileys"],
  poweredByHeader: false,
  // The Windows packager builds into a separate folder so a running dev server is not disturbed.
  distDir: process.env.TESTPILOT_DIST_DIR || ".next",
};

export default nextConfig;
