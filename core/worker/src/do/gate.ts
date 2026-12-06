// GateDO: one instance per gated repo (name = canonical repo). A thin Durable Object around
// src/gate/gate.ts; see that file for the invariants and docs/merge-gate.md for the design.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { HoldoutArtifactsError, numVar, TokenCache, type OpMeter } from "../artifacts";
import { makeGit } from "../git";
import "../git-engine";
import { Gate, type GateConfig, type PushInput, type ReportInput } from "../gate/gate";
import { log } from "../lib/util";

export function gateConfig(env: Env): GateConfig {
  const required = String(env.GATE_REQUIRED_CHECKS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return { canonical: String(env.GATE_CANONICAL_REPO ?? ""), intake: String(env.GATE_INTAKE_REPO ?? ""), required, pipeline: String(env.GATE_PIPELINE ?? "") };
}

/** Monthly op counter in this DO's storage; MAX_OPS (0/unset = count only) is the hard cap. */
function storageMeter(storage: DurableObjectStorage, env: Env): OpMeter {
  return {
    async charge(kind, n = 1) {
      const key = `ops:${new Date().toISOString().slice(0, 7)}`;
      const used = ((await storage.get<number>(key)) ?? 0) + n;
      const cap = numVar(env.MAX_OPS, 0);
      if (cap > 0 && used > cap) throw new HoldoutArtifactsError("OP_BUDGET_EXCEEDED", `gate Artifacts op budget exhausted (${used - n}/${cap}): refusing ${kind}`);
      await storage.put(key, used);
    },
  };
}

export class GateDO extends DurableObject<Env> {
  private gate: Gate;
  private reconcileMs: number;
  /** bootstrap ran in this instance: later calls spend no Artifacts ops (reconcile is the alarm's job) */
  private booted = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const meter = storageMeter(ctx.storage, env);
    const git = makeGit({ env, tokens: new TokenCache(env, meter), readScope: "read", meter });
    this.gate = new Gate({
      storage: ctx.storage,
      git,
      config: gateConfig(env),
      log: (...a) => log("gate", a.map(String).join(" ")),
      publish: (type, data) => log("gate", `${type} ${JSON.stringify(data)}`),
    });
    this.reconcileMs = Math.max(60_000, numVar(env.GATE_RECONCILE_MS, 3_600_000));
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.reconcileMs);
  }

  /**
   * Once per instance: bootstrap (the first run ever adopts canonical main), arm the reconcile alarm,
   * and apply an owner unfreeze from config (Gate.unfreeze accepts each acknowledged SHA once, so a
   * GATE_UNFREEZE_MAIN left set never undoes a later freeze).
   */
  private async ready(): Promise<void> {
    if (this.booted) return;
    await this.gate.bootstrap();
    const ack = String(this.env.GATE_UNFREEZE_MAIN ?? "").trim();
    if (ack && (await this.gate.status()).frozen) {
      const r = await this.gate.unfreeze(ack);
      log("gate", `unfreeze from GATE_UNFREEZE_MAIN: ${r.ok ? "ok" : r.reason}`);
    }
    await this.ensureAlarm();
    this.booted = true;
  }

  async report(r: ReportInput): Promise<{ accepted: boolean; stale?: boolean; reason?: string }> {
    await this.ready();
    return this.gate.report(r);
  }

  async onPush(repo: string, p: PushInput): Promise<{ routed: "canonical" | "intake" | "none" }> {
    const cfg = gateConfig(this.env);
    if (repo === cfg.canonical) {
      // Detection must not depend on Artifacts ops: record the event even if bootstrap cannot run.
      await this.ready().catch((e) => log("gate", `ready failed before a canonical event: ${String((e as Error)?.message ?? e)}`));
      await this.gate.onCanonicalPush(p);
      return { routed: "canonical" };
    }
    await this.ready();
    if (repo === cfg.intake) {
      await this.gate.onIntakePush(p);
      return { routed: "intake" };
    }
    return { routed: "none" };
  }

  /** State only (GET /gate). Spends no Artifacts op after the first bootstrap. */
  async status(): Promise<Record<string, unknown>> {
    await this.ready();
    return this.gate.status() as unknown as Record<string, unknown>;
  }

  override async alarm(): Promise<void> {
    try {
      await this.ready();
      await this.gate.reconcile();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + this.reconcileMs);
    }
  }
}
