# Paper Crane Supply storefront library (scenario seed)

A small ESM storefront library: catalog, cart, coupons, tax, shipping, checkout, inventory,
reports. Amounts are integer cents. Tests use the Holdout evaluator's API
(`import { test, assert } from "holdout:test"`); `test/<module>.test.js` covers `src/<module>.js`,
and `test/integration.test.js` holds cross-module behaviour (full checks only).
