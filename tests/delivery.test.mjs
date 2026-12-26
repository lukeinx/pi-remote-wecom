import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {WeComTransport} from '../daemon/wecom.mjs';
import {IdleUpgrade, metricsReport} from '../daemon/operations.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
  const config = {ownerUserId: 'test', botId: 'bot', inboxDir: path.join(dir, 'inbox')};
  const sent = [], received = [], all = [];
  t.after(() => {for (const tr of all) tr.stop(); fs.rmSync(dir, {recursive: true, force: true});});
  function open(options = {}) {
    const client = Object.assign(new EventEmitter(), {
      connect() {}, disconnect() {},
      async sendMessage(_, b) {sent.push(b.markdown.content);},
      async downloadFile() {return {filename: 'sample', buffer: Buffer.from('sample')};},
      async updateTemplateCard() {},
    });
    const tr = new WeComTransport({dir, config, client, textCoalesceMs: 0,
      onMessage: async (text, files, ack) => {received.push([text, files.length]); ack.media = true; return '';},
      ...options});
    tr.connected = true;
    all.push(tr);
    return tr;
  }
  return {open, sent, received, dir, config};
}
function frame(msgid, text) {
  return {body: {msgid, from: {userid: 'test'}, chattype: 'single',
    ...(text ? {msgtype: 'text', text: {content: text}} : {msgtype: 'file', file: {url: 'https://example.invalid/a'}})}};
}

test('enqueue while awaiting ACK drains in the same pass, in order', async t => {
  const {open} = setup(t), tr = open(), sent = [];
  let release;
  tr.client.sendMessage = async (_, b) => {
    sent.push(b.markdown.content);
    if (sent.length === 1) await new Promise(r => {release = r;});
  };
  await tr.send('one'); await tr.send('two'); release();
  await delay(30);
  assert.deepEqual(sent, ['one', 'two']);
});
test('bad packet and missing attachment do not starve later messages', async t => {
  const {open, sent, dir} = setup(t), tr = open();
  fs.writeFileSync(path.join(tr.outDir, '0.json'), '{');
  await tr.send({file: path.join(dir, 'gone')});
  await tr.send('healthy'); await tr.flush();
  assert.ok(sent.includes('healthy'));
  assert.ok(sent.some(text => text.includes('附件')));
  assert.equal(tr.queueFiles().length, 0);
});
test('retry backoff keeps cursor but lets independent notifications pass', async t => {
  const {open, sent} = setup(t), tr = open();
  tr.client.uploadMedia = async () => {throw Error('offline');};
  await tr.send({text: 'header', file: new URL(import.meta.url).pathname});
  await tr.send('healthy'); await tr.flush();
  assert.deepEqual(sent, ['header', 'healthy']);
  assert.equal(tr.queueFiles().length, 1);
});
test('stop and confirmation bypass a blocked handler, ordinary input stays ordered', async t => {
  const {open} = setup(t), seen = [];
  let release;
  const gate = new Promise(r => {release = r;});
  const tr = open({isPriorityMessage: s => s === 'stop', isPriorityCard: () => true,
    onCard: async () => {seen.push('ui'); return '';},
    onMessage: async s => {seen.push(s); if (s === 'slow') await gate; return '';}});
  tr.accept(frame('1', 'slow')); await delay(5);
  tr.accept(frame('2', 'other')); tr.accept(frame('3', 'stop'));
  const click = frame('4', 'card'); click.body.event = {task_id: 'task_ui_test'};
  tr.accept(click, true); await delay(10);
  release();
  assert.deepEqual(seen, ['slow', 'stop', 'ui']);
  await tr.inbound; assert.equal(seen.at(-1), 'other');
});

test('restart recovers isolated undelivered text once, never repeats an in-flight action', async t => {
  const {open, received, sent} = setup(t);
  const first = open();
  first.accept(frame('one', 'queued')); first.stop(); await first.inbound;
  const second = open(); second.recoverInbox(); await second.inbound;
  second.accept(frame('one', 'queued')); await second.inbound;
  assert.deepEqual(received, [['queued', 0]]);
  second.stop();
  let release;
  const blocked = open({onMessage: () => new Promise(r => {release = r;})});
  blocked.accept(frame('two', 'uncertain')); await delay(10); blocked.stop();
  const next = open(); next.recoverInbox(); await next.inbound; await next.flush();
  assert.equal(received.length, 1);
  assert.ok(sent.some(s => s.includes('状态不确定')));
  release(''); await blocked.inbound;
});
test('changed session prevents replay, pending files survive handoff and are consumed once', async t => {
  const {open, received, sent} = setup(t);
  let tr = open({recoveryKey: () => 'old'});
  tr.accept(frame('1', 'queued')); tr.stop(); await tr.inbound;
  tr = open({recoveryKey: () => 'new'}); tr.recoverInbox(); await tr.inbound;
  assert.ok(sent.some(s => s.includes('重新发送')));
  tr.accept(frame('2')); await tr.inbound; tr.stop();
  tr = open(); tr.accept(frame('3', 'read')); await tr.inbound; tr.stop();
  tr = open(); tr.accept(frame('4', 'another')); await tr.inbound;
  assert.deepEqual(received, [['read', 1], ['another', 0]]);
});
test('download concurrency bounded across frames, no silent overflow', async t => {
  const {open, sent} = setup(t), tr = open();
  let active = 0, high = 0;
  tr.client.downloadFile = async () => {
    high = Math.max(high, ++active); await delay(6); active--;
    return {buffer: Buffer.from('ok'), filename:'sample'};
  };
  for (let i = 0; i < 11; i++) tr.accept(frame(String(i)));
  await tr.inbound; await tr.flush();
  assert.equal(high, 2);
  assert.equal(tr.pendingMedia.length, 10);
  assert.ok(sent.some(s => s.includes('最多')));
});

test('DNS recovery reconnects once and never overrides auth failure, kicks or shutdown', async t => {
  const {open} = setup(t);
  let count = 0;
  const tr = open({lookup: async () => ({}), kickRetryDelays: [30000]});
  tr.client.connect = () => count++;
  const fail = () => {
    tr.client.emit('disconnected');
    tr.client.emit('error', Object.assign(Error('lookup failed'), {code: 'ENOTFOUND'}));
  };
  fail(); await tr.checkLink();
  assert.equal(count, 1);
  tr.client.emit('error', Object.assign(Error('auth'), {code: 'WS_AUTH_FAILURE_EXHAUSTED'}));
  await tr.checkLink(Date.now()+60000);
  assert.equal(count, 1);
  tr.client.emit('authenticated');
  tr.client.emit('event.disconnected_event', {});
  await tr.checkLink(Date.now()+120000);
  tr.stop();
  await tr.checkLink(Date.now()+180000);
  assert.equal(count, 1);
});
test('wake bypasses SDK backoff unless a different connection owns this bot', async t => {
  const {open} = setup(t);
  let count = 0, may = false;
  const tr = open({mayReconnect: () => may});
  tr.client.connect = () => count++;
  await tr.checkLink(Date.now()+60000);
  assert.equal(count, 0);
  may = true; await tr.checkLink(Date.now()+120000);
  assert.equal(count, 1);
});

test('idle sweep deletes only expired, unclaimed files and keeps the expiry notice', async t => {
  const {open, sent} = setup(t), tr = open();
  tr.accept(frame('file')); await tr.inbound;
  const local = tr.pendingMedia[0].local;
  tr.sweepMedia(Date.now() + 301000);
  assert.equal(fs.existsSync(local), false);
  tr.accept(frame('caption', 'note')); await tr.inbound; await tr.flush();
  assert.ok(sent.some(x => x.includes('超过 5 分钟')));
});
test('oversized local file degrades to text and is never uploaded', async t => {
  const {open, dir, sent} = setup(t), tr = open();
  const file = path.join(dir, 'too-big');
  fs.writeFileSync(file, 'a');
  fs.truncateSync(file, 50 * 1024 * 1024 + 1);
  await tr.send({file}); await tr.flush();
  assert.equal(tr.queueFiles().length, 0);
  assert.ok(sent.some(x => x.includes('50 MiB')));
  assert.ok(fs.existsSync(file));
});
test('owner and bot changes do not inherit pending media', async t => {
  const {open, config, received} = setup(t);
  const old = open();
  old.accept(frame('1')); await old.inbound; old.stop();
  const next = open({config: {...config, botId:'new-bot'}});
  next.accept(frame('2', 'next')); await next.inbound;
  assert.deepEqual(received, [['next',0]]);
});

test('unfinished task markers warn once after restart, settled tasks leave no warning', async t => {
  const {open, sent} = setup(t);
  const first = open(); first.recoverInbox();
  const run = {wait: () => new Promise(() => {})};
  first.trackRun(run); first.trackRun(run); first.trackRun({wait: async () => {}});
  await delay(1); first.stop();
  const second = open(); second.recoverInbox(); await second.flush(); second.stop();
  const third = open(); third.recoverInbox(); await third.flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /1 个手机任务未确认结束/);
});

test('authentication immediately retries messages delayed by an offline send', async t => {
  const {open, sent} = setup(t);
  const tr = open();
  const send = tr.client.sendMessage;
  tr.client.sendMessage = async () => {throw Error('transient');};
  await tr.send('offline'); await tr.flush();
  assert.equal(tr.queueFiles().length, 1);
  tr.client.emit('disconnected');
  tr.client.sendMessage = send;
  tr.client.emit('authenticated'); await tr.flush();
  assert.equal(sent.filter(s => s === 'offline').length, 1);
  assert.equal(tr.queueFiles().length, 0);
});

test('corrupt inbound state is isolated without blocking subsequent messages', async t => {
  const {open, received, sent} = setup(t);
  const old = open();
  old.recoverInbox(); old.stop();
  fs.writeFileSync(old.journal.file, '{');
  const next = open();
  next.accept(frame('new', 'ok'));
  await next.inbound; await next.flush();
  assert.deepEqual(received, [['ok', 0]]);
  assert.ok(sent.some(s => s.includes('已隔离')));
});

test('idle upgrade resets its quiet period on a new job, cancels and fires only once', () => {
  let busy = true, switched = 0;
  const job = new IdleUpgrade(() => !busy, () => switched++, {quietMs: 10});
  job.request(); job.request(); job.check(0); job.check(20);
  busy = false; job.check(30);
  busy = true; job.check(40);
  busy = false; job.check(60); job.check(69);
  job.cancel(); job.check(100);
  assert.equal(switched, 0);
  job.request(); job.check(110); job.check(120); job.check(150);
  assert.equal(switched, 1);
  assert.equal(job.pending, false);
});

test('timings persist across retry without contents or user IDs and protect active work', async t => {
  const {open, dir} = setup(t);
  let finish;
  const done = new Promise(r => {finish = r;});
  const tr = open({onMessage: async () => {
    tr.trackRun({wait: () => done});
    return 'sensitive-reply';
  }});
  tr.client.sendMessage = async () => {throw Error('offline');};
  tr.accept(frame('sensitive-msgid', 'sensitive-content'));
  assert.equal(tr.canUpgrade(), false);
  await tr.waitIdle(); await tr.flush();
  assert.equal(tr.canUpgrade(), false);
  tr.client.sendMessage = async () => {};
  tr.retryAfterReconnect = true;
  await tr.flush();
  assert.equal(tr.canUpgrade(), false);
  finish(); await delay(10);
  assert.equal(tr.canUpgrade(), true);
  tr.pendingMedia.push({at: Date.now()});
  assert.equal(tr.canUpgrade(), false);
  tr.metrics.flush();
  const raw = fs.readFileSync(path.join(dir, 'metrics.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /sensitive|ownerUserId|test|offline|botId/);
  const rows = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.event).sort(), ['accepted', 'dispatch', 'retry', 'sent', 'settled']);
  assert.ok(rows[0].id && rows.every(r => r.id === rows[0].id));
  assert.ok(rows.find(r => r.event === 'sent').total >= 0);
  assert.match(metricsReport(dir), /发送成功 1 · 重试 1/);
  assert.match(metricsReport(dir), /接收到企微确认  n=1/);
  assert.match(metricsReport(dir, Date.now()+86400001), /发送成功 0/);
});

test('metrics failure is isolated, reconnect has a duration, corrupt tail is ignored', async t => {
  const {open, dir, sent} = setup(t);
  const tr = open();
  tr.client.emit('disconnected'); tr.client.emit('authenticated');
  await tr.flush();
  tr.metrics.flush();
  fs.appendFileSync(path.join(dir, 'metrics.jsonl'), '{');
  assert.match(metricsReport(dir), /断线到重连/);
  tr.metrics.file = path.join(dir, 'absent', 'metrics.jsonl');
  await tr.send('ok'); await tr.flush(); tr.metrics.flush();
  assert.ok(sent.includes('ok'));
});
