import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "dev.mobivibe.app",
  appName: "MobiVibe",
  // The same build the gateway serves: one client for every device.
  webDir: "../web/dist",
  android: {
    // Lets the app reach a gateway at an http:// address. That's fine over
    // Tailscale or WireGuard, which encrypt the traffic themselves; on any
    // other network, use https.
    allowMixedContent: true,
  },
  server: {
    androidScheme: "https",
    cleartext: true,
  },
  plugins: {
    LocalNotifications: {
      smallIcon: "ic_stat_icon",
      iconColor: "#7dd3fc",
    },
  },
};

export default config;
