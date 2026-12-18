import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the API runs separately (npm run dev in ../server).
export default defineConfig({
  plugins: [react()],
  // The standalone iPhone app runs the server's calendar code (../server/src/core);
  // its packages must come from this app's node_modules, once.
  resolve: { dedupe: ["luxon", "rrule", "ical.js"] },
  // Keep the Host header, so the server sees the browser's writes as same-site.
  server: { proxy: { "/api": { target: "http://127.0.0.1:3000", changeOrigin: false } } },
  build: { outDir: "dist", sourcemap: true, chunkSizeWarningLimit: 1500 },
});
