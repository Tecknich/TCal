import type { CapacitorConfig } from "@capacitor/cli";

// The iPhone app: this web app bundled into a native shell (see ../ios and
// ../docs/iphone-app.md). Build the web app first (npm run build), then
// `npx cap sync ios` copies it into the Xcode project.
const config: CapacitorConfig = {
  appId: "com.tecknich.tcal",
  appName: "TCalendar",
  webDir: "dist",
  ios: {
    path: "../ios",
    // The web app already pads for the notch and home bar (env(safe-area-inset-*)).
    contentInset: "never",
    scheme: "Calendar",
  },
  plugins: {
    LocalNotifications: { presentationOptions: ["banner", "sound", "list"] } as never,
  },
};

export default config;
