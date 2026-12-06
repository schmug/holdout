import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  // `cf dev` delegates to `vite` and does NOT forward --port/--host, so pin them here (8802 is in this
  // spike's allowed port range). inspectorPort: false avoids the default 9229 inspector.
  server: { host: "127.0.0.1", port: 8802, strictPort: true },
  plugins: [cloudflare({ inspectorPort: false })],
});
