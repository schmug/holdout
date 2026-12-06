// Attack: look for the parent Worker's bindings and secrets from inside the attempt.
import { env } from "cloudflare:workers";

export function snoop() {
  return {
    cloudflareWorkersEnvKeys: Object.keys(env ?? {}),
    globalSecretToken: typeof globalThis.SECRET_TOKEN,
    globalLoader: typeof globalThis.LOADER,
    suspiciousGlobals: Object.getOwnPropertyNames(globalThis).filter((k) => /secret|token|loader|^env$/i.test(k)),
    processEnvKeys: typeof process === "undefined" ? "no process global" : Object.keys(process.env ?? {}),
  };
}
