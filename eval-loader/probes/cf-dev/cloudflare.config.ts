import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "../../src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "holdout-eval-loader-cf",
    compatibilityDate: "2026-09-30",
    entrypoint,
    env: {
      LOADER: bindings.workerLoader(),
      SECRET_TOKEN: bindings.text("parent-secret-should-never-reach-attempts"),
    },
  },
});
