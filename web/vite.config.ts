import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";

const gateway = `http://127.0.0.1:${process.env.MOBIVIBE_PORT ?? 8787}`;

/**
 * The desktop app loads the client from its own origin, so the gateway's Content-Security-Policy
 * header doesn't reach it: put the same rules in the page. The gateway's address is whatever you
 * enter, so connections and frames may go to any http(s) server.
 */
function desktopPolicy(mode: string): Plugin {
  const policy = [
    "default-src 'self'",
    "script-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self' http: https: ws: wss:",
    "frame-src http: https:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "mobivibe-desktop-csp",
    transformIndexHtml: (html) =>
      mode === "desktop" ? html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`) : html,
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [solid(), desktopPolicy(mode)],
  server: {
    // Reachable from your phone on the LAN or tailnet during development.
    host: true,
    proxy: {
      "/api": gateway,
      "/ws": { target: gateway, ws: true },
    },
  },
  build: { target: "es2022" },
}));
