import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Default (what run-probe.sh uses on the Mac): the ARTIFACTS binding is proxied by `cf dev` to
// the real Artifacts service in your account, namespace "default", exactly like
// ~/Projects/artifacts-worker. Repos the probe creates are real repos on Cloudflare; the probe
// deletes them all before it exits.
//
// `run-probe.sh --emulator` sets PROBE_EMULATOR_URL instead: then there is no ARTIFACTS binding,
// the Worker talks to the local emulator (../../emulator) over its REST API, and vite.config.ts
// turns remote bindings off. That mode only proves the scripts work; its numbers mean nothing.
const processEnv: Record<string, string | undefined> =
	(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const emulatorUrl = processEnv.PROBE_EMULATOR_URL;

export default defineConfig({
	worker: {
		name: "holdout-artifacts-probe",
		compatibilityDate: "2026-09-30",
		entrypoint,
		env: emulatorUrl
			? {
					PROBE_MODE: bindings.text("emulator"),
					EMULATOR_URL: bindings.text(emulatorUrl),
					EMULATOR_ACCOUNT_ID: bindings.text(
						processEnv.PROBE_EMULATOR_ACCOUNT ?? "0123456789abcdef0123456789abcdef",
					),
					EMULATOR_NAMESPACE: bindings.text("default"),
					// The emulator's static local API token (not a Cloudflare credential).
					EMULATOR_API_TOKEN: bindings.text("local-dev-token"),
				}
			: {
					PROBE_MODE: bindings.text("remote"),
					ARTIFACTS: bindings.artifacts({
						namespace: "default",
						dev: { remote: true },
					}),
				},
	},
});
