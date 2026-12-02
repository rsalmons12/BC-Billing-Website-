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
    // "never": the web app owns safe-area handling via CSS env(safe-area-inset-*)
    // (padding-top on the app shell for the status bar, padding-bottom on the
    // bottom nav for the home indicator). Requires a native rebuild to apply.
    contentInset: "never",
  },
};

export default config;
