import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// run-probe.sh sets PROBE_PORT (default 8789, next to artifacts-worker's 8788) and, only in
// --emulator mode, PROBE_EMULATOR_URL. In emulator mode remote bindings are switched off, so
// nothing in this dev server can reach Cloudflare.
const port = Number(process.env.PROBE_PORT ?? 8789);
const emulator = Boolean(process.env.PROBE_EMULATOR_URL);

export default defineConfig({
	plugins: [
		cloudflare({
			inspectorPort: false, // no extra debugger port
			persistState: false, // no local state is needed
			tunnel: false, // never expose this dev server
			remoteBindings: !emulator,
		}),
	],
	server: {
		// This dev server hands out Artifacts repo tokens: loopback only, fixed port.
		host: "127.0.0.1",
		port,
		strictPort: true,
		// probe.mjs writes results and logs inside the project; don't watch them.
		watch: { ignored: ["**/results/**", "**/logs/**"] },
	},
	clearScreen: false,
});
