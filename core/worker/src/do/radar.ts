// RadarDO (one per deployment): the append-only event log, webhook de-duplication, and
// fan-out to dashboards over Server-Sent Events (GET /stream).
//
// Production note: SSE keeps the DO pinned in memory while clients are connected; the
// production version would use hibernatable WebSockets (ctx.acceptWebSocket) instead.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { redactTokens } from "../lib/util";

export interface RadarEvent {
  seq: number;
  ts: number;
  type: string;
  project: string | null;
  data: Record<string, unknown>;
}

interface Sub {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  project: string | null;
}

const enc = new TextEncoder();

export class RadarDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private subs = new Set<Sub>();
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private stats = { deliveries: 0, duplicates: 0, routed: 0, latencies: [] as number[] };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, project TEXT, data TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, ts INTEGER NOT NULL)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS events_type ON events(type)`);
  }

  /**
   * At-least-once webhook deliveries: returns duplicate=true when this (namespace, repo, ref,
   * before, after) was already seen. Non-push events are keyed by type + repo + timestamp.
   */
  ingest(envelope: { type?: string; source?: { namespace?: string; repoName?: string }; payload?: Record<string, unknown>; metadata?: { eventTimestamp?: string } }): { duplicate: boolean; key: string } {
    this.stats.deliveries++;
    const ns = envelope.source?.namespace ?? "";
    const repo = envelope.source?.repoName ?? "";
    const p = envelope.payload ?? {};
    const key =
      envelope.type === "cf.artifacts.repo.pushed"
        ? `push|${ns}|${repo}|${p.ref}|${p.before}|${p.after}`
        : `${envelope.type}|${ns}|${repo}|${envelope.metadata?.eventTimestamp ?? ""}`;
    const cur = this.sql.exec(`INSERT OR IGNORE INTO seen (key, ts) VALUES (?, ?)`, key, Date.now());
    const duplicate = cur.rowsWritten === 0;
    if (duplicate) this.stats.duplicates++;
    else this.stats.routed++;
    return { duplicate, key };
  }

  /** Review fix: undo ingest() when routing the event failed, so the retried delivery is processed (at-least-once, not at-most-once). */
  forget(key: string): void {
    const cur = this.sql.exec(`DELETE FROM seen WHERE key = ?`, key);
    if (cur.rowsWritten > 0) this.stats.routed = Math.max(0, this.stats.routed - 1);
  }

  noteLatency(ms: number): void {
    this.stats.latencies.push(ms);
    if (this.stats.latencies.length > 500) this.stats.latencies.shift();
  }

  getStats() {
    const l = [...this.stats.latencies].sort((a, b) => a - b);
    const q = (p: number) => (l.length ? l[Math.min(l.length - 1, Math.floor(p * l.length))] : null);
    return { deliveries: this.stats.deliveries, duplicates: this.stats.duplicates, routed: this.stats.routed, eventLatencyMs: { n: l.length, p50: q(0.5), p95: q(0.95), max: l.length ? l[l.length - 1] : null } };
  }

  publish(type: string, project: string | null, data: Record<string, unknown> = {}): RadarEvent {
    const ts = Date.now();
    const clean = redactTokens(data);
    const text = JSON.stringify(clean);
    const row = this.sql.exec<{ seq: number }>(`INSERT INTO events (ts, type, project, data) VALUES (?, ?, ?, ?) RETURNING seq`, ts, type, project, text).one();
    const ev: RadarEvent = { seq: row.seq, ts, type, project, data: clean };
    this.broadcast(ev);
    return ev;
  }

  list(opts: { since?: number; limit?: number; type?: string; project?: string } = {}): RadarEvent[] {
    const since = opts.since ?? 0;
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const where: string[] = ["seq > ?"];
    const args: (string | number)[] = [since];
    if (opts.type) {
      where.push("type = ?");
      args.push(opts.type);
    }
    if (opts.project) {
      where.push("(project = ? OR project IS NULL)");
      args.push(opts.project);
    }
    const rows = this.sql
      .exec<{ seq: number; ts: number; type: string; project: string | null; data: string }>(`SELECT seq, ts, type, project, data FROM events WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`, ...args, limit)
      .toArray();
    return rows.map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, project: r.project, data: JSON.parse(r.data) }));
  }

  recent(limit = 200, project?: string): RadarEvent[] {
    const rows = this.sql
      .exec<{ seq: number; ts: number; type: string; project: string | null; data: string }>(
        project
          ? `SELECT seq, ts, type, project, data FROM events WHERE project = ? OR project IS NULL ORDER BY seq DESC LIMIT ?`
          : `SELECT seq, ts, type, project, data FROM events ORDER BY seq DESC LIMIT ?`,
        ...(project ? [project, limit] : [limit]),
      )
      .toArray();
    return rows.reverse().map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, project: r.project, data: JSON.parse(r.data) }));
  }

  private frame(ev: RadarEvent): Uint8Array {
    return enc.encode(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
  }

  private broadcast(ev: RadarEvent): void {
    if (this.subs.size === 0) return;
    const bytes = this.frame(ev);
    for (const s of this.subs) {
      if (s.project && ev.project && s.project !== ev.project) continue;
      this.write(s, bytes);
    }
  }

  private write(s: Sub, bytes: Uint8Array): void {
    // A stalled client must not stall publishers: drop it once its queue grows too long.
    if ((s.writer.desiredSize ?? 0) < -256) {
      this.drop(s);
      return;
    }
    s.writer.write(bytes).catch(() => this.drop(s));
  }

  private drop(s: Sub): void {
    if (!this.subs.delete(s)) return;
    s.writer.close().catch(() => {});
    if (this.subs.size === 0 && this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/stream") return new Response("not found", { status: 404 });
    const project = url.searchParams.get("project");
    const sinceRaw = url.searchParams.get("since") ?? request.headers.get("last-event-id");
    const since = sinceRaw !== null && sinceRaw !== "" ? Number(sinceRaw) : NaN;
    const ts = new TransformStream<Uint8Array, Uint8Array>(undefined, { highWaterMark: 1024 }, { highWaterMark: 1024 });
    const writer = ts.writable.getWriter();
    const sub: Sub = { writer, project };
    writer.write(enc.encode(`retry: 1500\n: holdout radar\n\n`)).catch(() => {});
    const replay = Number.isFinite(since) ? this.list({ since, limit: 2000, project: project ?? undefined }) : this.recent(50, project ?? undefined);
    for (const ev of replay) writer.write(this.frame(ev)).catch(() => {});
    this.subs.add(sub);
    if (!this.keepalive) {
      this.keepalive = setInterval(() => {
        for (const s of this.subs) this.write(s, enc.encode(`: ping ${Date.now()}\n\n`));
      }, 15_000);
    }
    request.signal?.addEventListener?.("abort", () => this.drop(sub));
    return new Response(ts.readable, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
    });
  }

  subscribers(): number {
    return this.subs.size;
  }
}
