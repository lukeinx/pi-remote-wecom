import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash, randomUUID} from 'node:crypto';

export function fingerprint(dir, include = () => true) {
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.endsWith('.mjs') && include(name)) hash.update(name).update(fs.readFileSync(path.join(dir, name)));
  }
  return hash.digest('hex').slice(0, 12);
}

export function noteBuild(dir, build) {
  try {
    fs.writeFileSync(path.join(dir, 'loaded-build.json'), JSON.stringify({build, at: Date.now()}), {mode: 0o600});
  } catch { /* diagnostics are optional */ }
}

// A single cancellable request. Recheck on every tick, including the tick that
// drains intake. No new work is rejected while waiting for the quiet window.
export class IdleUpgrade {
  constructor(idle, switchNow, {quietMs = 3000, tickMs = 500, onError = () => {}} = {}) {
    Object.assign(this, {idle, switchNow, quietMs, tickMs, onError});
  }
  get pending() { return Boolean(this.timer); }
  request() {
    if (this.pending) return '已在等待空闲切换。';
    this.timer = setInterval(() => this.check(), this.tickMs);
    this.timer.unref?.();
    return '已预约空闲切换。任务和消息处理完后自动重载，发送「重启 cancel」取消。';
  }
  cancel() {
    const was = this.pending;
    clearInterval(this.timer);
    this.timer = null;
    this.since = null;
    return was ? '已取消空闲切换。' : '没有待处理的空闲切换。';
  }
  check(now = Date.now()) {
    if (!this.pending) return;
    try {
      if (!this.idle()) { this.since = null; return; }
      this.since ??= now;
      if (now - this.since < this.quietMs) return;
      this.cancel();
      this.switchNow();
    } catch { this.cancel(); this.onError(); }
  }
}

const flow = new AsyncLocalStorage();
const LIMIT = 256 * 1024;
const metricFile = dir => path.join(dir, 'metrics.jsonl');
const elapsed = (end, start) => Number.isFinite(start) && start > 0 && end >= start ? end - start : undefined;

// Only numeric timings and a locally generated, short-lived correlation ID.
// Buffer small batches. Metrics must never block delivery on a disk error.
export class Metrics {
  constructor(dir) {
    this.file = metricFile(dir);
    this.rows = [];
    this.runs = new WeakMap();
  }
  enter(card, fn) {
    return flow.run({id: randomUUID(), kind: card ? 'card' : 'message', received: Date.now()}, fn);
  }
  dispatch() {
    const ctx = flow.getStore();
    if (!ctx || ctx.dispatched) return;
    ctx.dispatched = Date.now();
    this.record('dispatch', ctx, {queue: elapsed(ctx.dispatched, ctx.received)});
  }
  accepted(run) {
    const ctx = flow.getStore();
    const start = Date.now();
    if (ctx) this.runs.set(run, ctx);
    this.record('accepted', ctx, {accept: elapsed(start, ctx?.dispatched)});
    void run.wait().then(() => this.record('settled', ctx, {
      run: elapsed(Date.now(), start), failed: Boolean(run.error || run.aborted),
    })).catch(() => {});
  }
  forRun(run, fn) { return flow.run(this.runs.get(run), fn); }
  packet() { return {...flow.getStore(), enqueued: Date.now()}; }
  ack(packet, start, ok) {
    const trace = packet.trace;
    const now = Date.now();
    this.record(ok ? 'sent' : 'retry', trace, {
      handler: elapsed(trace?.enqueued, trace?.dispatched),
      outbox: elapsed(start, trace?.enqueued), sdk: elapsed(now, start),
      total: ok ? elapsed(now, trace?.received) : undefined,
    });
  }
  record(event, ctx, times = {}) {
    if (this.rows.length >= 256) return;
    const id = typeof ctx?.id === 'string' && /^[0-9a-f-]{36}$/.test(ctx.id) ? ctx.id : undefined;
    const kind = ['message', 'card'].includes(ctx?.kind) ? ctx.kind : undefined;
    this.rows.push(JSON.stringify({at: Date.now(), event, id, kind, ...times}));
    this.timer ??= setTimeout(() => this.flush(), 250).unref();
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.rows.length) return;
    const batch = this.rows.splice(0).join('\n') + '\n';
    try {
      if ((fs.statSync(this.file, {throwIfNoEntry: false})?.size || 0) + batch.length > LIMIT)
        fs.renameSync(this.file, this.file + '.1');
      fs.appendFileSync(this.file, batch, {mode: 0o600});
    } catch { /* the transport must still operate on a read-only volume */ }
  }
}

export function metricsReport(dir, now = Date.now()) {
  const rows = [];
  for (const suffix of ['.1', '']) {
    let text;
    try { text = fs.readFileSync(metricFile(dir) + suffix, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row.at >= now - 86400000 && row.at <= now) rows.push(row);
      } catch { /* tolerate a partial last line */ }
    }
  }
  const count = event => rows.filter(r => r.event === event).length;
  const lines = ['最近 24 小时（滚动保留，单位 ms）',
    `入站 ${count('dispatch')} · 任务结束 ${count('settled')} · 发送成功 ${count('sent')} · 重试 ${count('retry')} · 断连 ${count('disconnect')}`];
  for (const [key, label] of Object.entries({queue: '接收到分派', accept: '分派到任务受理', run: '受理到结束',
    handler: '分派到回复入队', outbox: '入队到最后一次发送', sdk: '发送到 SDK 确认', total: '接收到企微确认', reconnect: '断线到重连'})) {
    const data = rows.filter(r => r.event !== 'retry' && Number.isFinite(r[key])).map(r => r[key]).sort((a,b) => a-b);
    const pct = p => data[Math.ceil(data.length * p) - 1];
    if (data.length) lines.push(`${label}  n=${data.length}  P50 ${pct(.5)}  P95 ${pct(.95)}`);
  }
  try {
    const {build} = JSON.parse(fs.readFileSync(path.join(dir, 'loaded-build.json'), 'utf8'));
    if (/^[0-9a-f]{12}$/.test(build)) {
      const disk = fingerprint(path.dirname(fileURLToPath(import.meta.url)));
      lines.unshift(`上次加载 ${build} · 磁盘 ${disk}${disk === build ? '' : ' · 待切换'}`);
    }
  } catch { /* first launch */ }
  return lines.join('\n');
}
