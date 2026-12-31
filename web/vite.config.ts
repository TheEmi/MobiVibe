import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

const gateway = `http://127.0.0.1:${process.env.MOBIVIBE_PORT ?? 8787}`;

export default defineConfig({
  plugins: [solid()],
  server: {
    // Reachable from your phone on the LAN or tailnet during development.
    host: true,
    proxy: {
      "/api": gateway,
      "/ws": { target: gateway, ws: true },
    },
  },
  build: { target: "es2022" },
});
