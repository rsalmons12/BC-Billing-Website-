import type { CapacitorConfig } from "@capacitor/cli";

// Wraps the hosted Recovery Desk web app as native iOS/Android apps.
// The app is a server-rendered Next.js site, so the native shell loads the
// live URL rather than a static bundle. Change `server.url` if your domain
// changes (or to a Vercel preview while testing).
const config: CapacitorConfig = {
  appId: "cloud.bcbilling.app",
  appName: "BC Billing",
  webDir: "public",
  server: {
    // Loads the live hosted app. Points at the Render URL, which is the
    // reliably-reachable host; change to https://bcbilling.cloud once that
    // domain is pointed at Render.
    url: "https://bc-billing.onrender.com",
    cleartext: false,
  },
  ios: {
    // The installed app ships with "always" (auto-insets content by the top safe
    // area). We compensate for that shift in CSS (app shell height subtracts the
    // top inset) so the fix reaches the installed app live, without a rebuild.
    contentInset: "always",
  },
};

export default config;
