import {Metrics} from './operations.mjs';
import {lookup as dnsLookup} from 'node:dns/promises';
import {networkInterfaces} from 'node:os';
import {Inbox, withDownloadSlot} from './inbox.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile} from 'node:child_process';
import {WSClient} from '@wecom/aibot-node-sdk';
import {WELCOME_FILE, BIND_FILE, BIND_MAX_FAILURES, RESTART_FILE, RESTART_NOTICE_TTL_MS} from './config.mjs';

function localNetwork() {
  try {
    return Object.values(networkInterfaces()).flat().filter(x => x && !x.internal)
      .map(x => x.address).sort().join(',');
  } catch { return ''; }
}
export const PENDING_MEDIA_TTL_MS = 5 * 60 * 1000;
export const TEXT_COALESCE_MS = 600;
export const MEDIA_TAIL_MS = 300;
export const MAX_COALESCE_MS = 2000;
export const KICK_RETRY_DELAYS_MS = [10_000, 30_000];
export const KICK_STABLE_MS = 60_000;

export function notifyDesktop(title, body) {
  if (process.platform !== 'darwin') return;
  try {
    execFile('osascript', [
      '-e', 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run',
      '--', String(body || ''), String(title || ''),
    ], {timeout: 5000}, () => {});
  } catch {}
}
export const MARKDOWN_MAX_BYTES = 20_000;
// 企微回调侧上限。官方文档（开发者中心「接收消息」）表述为「仅支持 100M 大小以内的文件
// 与视频回调」，未给出精确字节定义；本项目按 100 MiB（104,857,600 字节）实现。
// 该检查发生在完整下载并解密之后（SDK 的 downloadFile 返回整个 Buffer），因此它只能
// 拦住超限结果继续落盘，并不能降低下载/解密期间的峰值内存。
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MARKDOWN_ATTACHMENT_NOTICE = '正文超过企微单条消息上限，已作为 Markdown 附件发送。';

// Keep one Markdown message below the project's 20,000-byte safety limit.
// This is deliberately below WeCom's documented 20,480-byte ceiling.
export function splitMarkdown(text, limit = MARKDOWN_MAX_BYTES) {
  const parts = []; let part = ''; let bytes = 0;
  for (const char of String(text)) {
    const n = Buffer.byteLength(char);
    if (bytes + n > limit) { parts.push(part); part = ''; bytes = 0; }
    part += char; bytes += n;
  }
  if (part) parts.push(part);
  return parts;
}
function markdownSteps(text, dir) {
  const value = String(text || '');
  if (Buffer.byteLength(value) <= MARKDOWN_MAX_BYTES)
    return splitMarkdown(value).map(textPart => ({kind: 'text', text: textPart}));
  const file = path.join(dir, `message-${Date.now()}-${crypto.randomUUID()}.md`);
  fs.writeFileSync(file, value, {mode: 0o600, flag: 'wx'});
  return [
    {kind: 'text', text: MARKDOWN_ATTACHMENT_NOTICE},
    {kind: 'file', file},
  ];
}
export function nativeCard(card) {
  if (card.card_type !== 'vote_interaction') return card;
  return {
    card_type: 'vote_interaction', main_title: {title: card.title, ...(card.desc ? {desc: card.desc} : {})}, task_id: card.task_id,
    checkbox: {question_key: card.task_id, mode: card.mode === 1 ? 1 : 0, option_list: card.options},
    submit_button: {text: card.submit_text || '选择会话', key: 'submit'},
  };
}
// Production callbacks nest fields inside template_card_event; older SDK examples flatten them.
export function cardEvent(event) {
  return event?.template_card_event ?? event ?? {};
}
// Keep the original card intact on update: only lock the options and relabel the submit button.
// WeCom's submit_button has no disable/style field; checkbox.disable greys out the options.
export function disabledSelectionCard(event, original) {
  const nested = cardEvent(event);
  const taskId = nested.task_id || original?.task_id || '';
  const selected = selectedIds(nested);
  if (original?.checkbox?.option_list?.length) {
    const chosen = new Set(selected);
    return {
      ...original,
      task_id: taskId,
      checkbox: {
        ...original.checkbox,
        disable: true,
        option_list: original.checkbox.option_list.map(option => ({...option, is_checked: chosen.has(option.id)})),
      },
      submit_button: {...original.submit_button, text: '已选择', key: original.submit_button?.key || 'submit'},
    };
  }
  // Original card unknown (e.g. very old card): minimal locked card.
  const optionIds = selected.length ? selected : ['selected'];
  return {
    card_type: 'vote_interaction',
    task_id: taskId,
    main_title: {title: '已收到选择', desc: '处理结果稍后送达'},
    checkbox: {
      question_key: taskId,
      mode: 0,
      disable: true,
      option_list: optionIds.map(id => ({id, text: '已选择', is_checked: true})),
    },
    submit_button: {text: '已选择', key: 'submit'},
  };
}
export function selectedIds(event) {
  event = cardEvent(event);
  const selected = event?.selected_items;
  const entries = Array.isArray(selected) ? selected : selected?.selected_item;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(item => item.option_ids?.option_id || item.option_ids || [])
    .filter(id => typeof id === 'string');
}
export function messageParts(body) {
  const texts = []; const media = [];
  const add = (item) => {
    if (item.msgtype === 'text') texts.push(item.text?.content || '');
    else if (item.msgtype === 'voice') texts.push(item.voice?.content || '');
    else if (['image', 'file'].includes(item.msgtype)) {
      const file = item[item.msgtype];
      if (file?.url) media.push({...file, kind: item.msgtype});
    }
  };
  if (body.msgtype === 'mixed') for (const item of body.mixed?.msg_item || []) add(item);
  else add(body);
  return {text: texts.join('\n').trim(), media};
}
const writeJson = (file, value) => {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), {mode: 0o600});
  fs.renameSync(tmp, file);
};

/** Exactly one daemon owns the bot. Only the configured owner's direct chat is accepted.
 * Durable outgoing queue is at-least-once: a lost server ACK may cause a duplicate.
 */
export const WELCOME = 'Pi Remote 已连接，发送 `帮助` 查看命令。';
export const RESTART_NOTICE = 'Pi Remote 已重启，企微已连接，发送 `帮助` 查看命令。';
export const BIND_DONE = '绑定成功，Pi Remote 已连接，发送 `帮助` 查看命令。';
/**
 * 绑定成功卡片（text_notice）。真机实测约束：main_title 必填；card_action 必须是有效跳转（type 0 或缺省会被拒收）。
 * 不用 source，避免与 main_title 重复显示「Pi Remote」。jump_list type 3 = 点击代用户发送 question。
 */
export const BIND_CARD = {
  card_type: 'text_notice',
  main_title: {title: 'Pi Remote'},
  emphasis_content: {title: '绑定成功', desc: '仅接收你的消息'},
  jump_list: [
    {type: 3, title: '活跃会话', question: '活跃会话'},
    {type: 3, title: '查看帮助', question: '帮助'},
  ],
  card_action: {type: 1, url: 'https://pi.dev'},
};
export const BIND_HINT = '尚未绑定。请在电脑 Pi 执行 `/remote bind`，把显示的 6 位绑定码发到这里。';
export class WeComTransport {
  constructor({
    config, dir, onMessage, onCard, onBind = () => {}, log = () => {}, client,
    kickRetryDelays = KICK_RETRY_DELAYS_MS, kickStableMs = KICK_STABLE_MS, onKickExhausted = null,
    textCoalesceMs = TEXT_COALESCE_MS, mediaTailMs = MEDIA_TAIL_MS, maxCoalesceMs = MAX_COALESCE_MS,
    recoveryKey = () => '', lookup = dnsLookup, mayReconnect = () => true,
    isPriorityCard = () => false, isPriorityMessage = () => false,
    shouldCoalesceText = () => true,
  }) {
    this.recoveryKey = recoveryKey;
    this.lookup = lookup;
    this.mayReconnect = mayReconnect;
    this.lastTick = Date.now();
    this.network = localNetwork();
    this.config = config; this.dir = dir; this.log = log; this.onBind = onBind;
    this.metrics = new Metrics(dir);
    this.onMessage = onMessage; this.onCard = onCard;
    this.kickRetryDelays = Array.isArray(kickRetryDelays) ? kickRetryDelays : [];
    this.kickStableMs = kickStableMs;
    this.onKickExhausted = onKickExhausted;
    this.textCoalesceMs = textCoalesceMs;
    this.mediaTailMs = mediaTailMs;
    this.maxCoalesceMs = maxCoalesceMs;
    this.inflightPriority = new Set();
    this.isPriorityCard = isPriorityCard; this.isPriorityMessage = isPriorityMessage;
    this.shouldCoalesceText = shouldCoalesceText;
    this.kickAttempts = 0; this.kickRetryTimer = null; this.kickStableTimer = null; this.fatalError = '';
    this.connected = false; this.reason = '未连接'; this.working = false;
    this.sequence = 0; this.closed = false; this.inbound = Promise.resolve(); this.pendingMedia = []; this.openTextSlot = null;
    this.outDir = path.join(dir, 'outbox'); fs.mkdirSync(this.outDir, {recursive: true, mode: 0o700});
    this.markdownDir = path.join(dir, 'markdown'); fs.mkdirSync(this.markdownDir, {recursive: true, mode: 0o700});
    this.cardsFile = path.join(dir, 'cards.json'); this.cards = new Map();
    try { this.cards = new Map(JSON.parse(fs.readFileSync(this.cardsFile, 'utf8'))); } catch {}
    this.seenFile = path.join(dir, 'seen.json'); this.seen = new Map();
    try { this.seen = new Map(JSON.parse(fs.readFileSync(this.seenFile, 'utf8'))); } catch {}
    // SDK debug logs contain credentials and signed attachment URLs: do not forward them.
    this.client = client || new WSClient({botId: config.botId, secret: config.secret,
      maxReconnectAttempts: -1, maxAuthFailureAttempts: 3, requestTimeout: 10000,
      ...(config.wsUrl ? {wsUrl: config.wsUrl} : {}),
      logger: {debug() {}, info() {}, warn() {}, error() {}}});
    this.welcomeFile = path.join(dir, WELCOME_FILE);
    this.restartFile = path.join(dir, RESTART_FILE);
    this.client.on('authenticated', () => {
      if (this.closed) return;
      if (this.offlineAt) {
        this.log(`企微恢复，断开 ${Math.max(0, Date.now() - this.offlineAt)}ms，错误 ${this.failures || 0} 次`);
        this.retryAfterReconnect = true;
      }
      this.network = localNetwork();
      this.lastTick = Date.now();
      this.dnsFailed = this.authBlocked = false;
      this.offlineAt = this.failures = 0;
      this.failureKind = '';
      try { this.recoverInbox(); } catch { this.log('入站记录读取失败'); }
      clearTimeout(this.kickRetryTimer); this.kickRetryTimer = null;
      if (this.lostAt) {
        this.metrics.record('connected', null, {reconnect: Math.max(0, Date.now() - this.lostAt)});
        this.lostAt = 0;
      }
      this.connected = true; this.fatalError = '';
      this.reason = this.bound() ? '已连接' : '已连接，待绑定验证';
      if (this.kickAttempts > 0) {
        this.log(`企微重连成功（第 ${this.kickAttempts} 次自愈重试）`);
        clearTimeout(this.kickStableTimer);
        this.kickStableTimer = setTimeout(() => {
          this.kickStableTimer = null;
          this.kickAttempts = 0;
        }, this.kickStableMs);
        this.kickStableTimer.unref?.();
      }
      if (this.bound())
        this.greetOnce();
      void this.flush();
    });
    this.client.on('disconnected', () => {
      if (!this.closed && !this.lostAt) {
        this.lostAt = Date.now();
        this.metrics.record('disconnect');
      }
      this.offlineAt ||= Date.now();
      this.connected = false;
      clearTimeout(this.kickStableTimer); this.kickStableTimer = null;
      if (!this.fatalError && !this.kickRetryTimer) this.reason = '连接断开，等待重连';
    });
    this.client.on('reconnecting', () => {
      this.connected = false;
      if (!this.fatalError && !this.kickRetryTimer) this.reason = '重连中';
    });
    this.client.on('error', error => {
      if (!this.fatalError && !this.kickRetryTimer) this.reason = '连接或鉴权错误';
      this.noteFailure(error);
    });
    this.client.on('event.disconnected_event', () => {
      this.connected = false;
      clearTimeout(this.kickStableTimer); this.kickStableTimer = null;
      clearTimeout(this.kickRetryTimer); this.kickRetryTimer = null;
      this.client.disconnect(); // Stop current socket immediately.
      if (this.closed || this.draining) return;
      if (this.kickAttempts < this.kickRetryDelays.length) {
        const delay = this.kickRetryDelays[this.kickAttempts++];
        const secs = Math.max(1, Math.round(delay / 1000));
        this.reason = `连接被服务端断开，${secs} 秒后重试（${this.kickAttempts}/${this.kickRetryDelays.length}）`;
        this.log(`收到企微 disconnected_event，${secs} 秒后尝试重连（${this.kickAttempts}/${this.kickRetryDelays.length}）`);
        this.kickRetryTimer = setTimeout(() => {
          this.kickRetryTimer = null;
          if (this.closed || this.draining) return;
          this.reason = '重连中';
          this.client.connect();
        }, delay);
        this.kickRetryTimer.unref?.();
        return;
      }
      this.fatalError = '机器人被其他连接占用，请停用重复连接后重启';
      this.reason = this.fatalError;
      this.log(this.fatalError);
      try { this.onKickExhausted?.(this.fatalError); } catch {}
    });
    this.client.on('message', frame => this.accept(frame));
    this.client.on('event.template_card_event', frame => this.accept(frame, true));
    this.client.on('event.enter_chat', frame => {
      // 主人进会话不打招呼：首次欢迎和重启通知已在连上时主动发过。只给未绑定的人提示绑定。
      if (this.closed || this.draining || this.authorized(frame.body) || this.bound() || !this.bindable(frame.body)) return;
      // 欢迎语回复只支持 text（不渲染 Markdown，反引号会原样显示）：改发 markdown 消息，命令才显示为行内代码。
      void this.client.sendMessage(frame.body.from.userid, {msgtype: 'markdown', markdown: {content: BIND_HINT}}).catch(() => {});
    });
  }
  /** Proactive welcome once per bot+owner; /remote setup clears the marker so each setup greets again. */
  greetOnce() {
    const key = `${this.config.botId}\n${this.config.ownerUserId}`;
    if (this.greetRestarted())
      return;
    try { if (JSON.parse(fs.readFileSync(this.welcomeFile, 'utf8')).key === key) return; } catch {}
    try { writeJson(this.welcomeFile, {key}); } catch { this.log('欢迎标记写入失败'); return; }
    void this.send(WELCOME);
  }
  /**
   * 进程重启后主动发一条「已连接」。SDK 每次 WebSocket 重连都会触发 authenticated，
   * 因此只看磁盘上的一次性标记：旧进程优雅退出前写入，这里消费掉；网络抖动不会有标记。
   * 标记过期（长时间未启动）视为无效并删除，避免隔天开机补发一条莫名其妙的提示。
   */
  greetRestarted() {
    let mark = null;
    try { mark = JSON.parse(fs.readFileSync(this.restartFile, 'utf8')); } catch { return false; }
    try { fs.rmSync(this.restartFile, {force: true}); } catch {}
    if (mark?.botId !== this.config.botId || Date.now() - Number(mark?.at || 0) > RESTART_NOTICE_TTL_MS)
      return false;
    void this.send(RESTART_NOTICE);
    return true;
  }
  /** 优雅退出前调用：留一条标记，让接管的新进程连上后主动通知一次。 */
  markRestartPending() {
    if (!this.bound())
      return;
    try { writeJson(this.restartFile, {at: Date.now(), botId: this.config.botId}); }
    catch { this.log('重启标记写入失败'); }
  }
  bound() {return Boolean(this.config.ownerUserId);}
  /** Direct chat to this bot from a real sender: the only shape that may bind or control. */
  bindable(body) {
    return typeof body?.from?.userid === 'string' && Boolean(body.from.userid)
      && (body?.chattype === 'single' || (!body?.chattype && !body?.chatid))
      && (!body.aibotid || body.aibotid === this.config.botId);
  }
  authorized(body) {
    return this.bound() && this.bindable(body) && body.from.userid === this.config.ownerUserId;
  }
  /**
   * Unbound daemon: the first direct-chat sender who presents the current one-time code becomes owner.
   * Code lives in bind.json (600), expires, and is burned after BIND_MAX_FAILURES wrong 6-digit guesses.
   * Replies go straight to the sender, never through the owner outbox.
   */
  async tryBind(body, text) {
    const to = body.from.userid;
    const reply = content => this.client.sendMessage(to, {msgtype: 'markdown', markdown: {content}}).catch(() => {});
    const file = path.join(this.dir, BIND_FILE);
    let pending = null;
    try { pending = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (this.bindLocked) { this.log('绑定：已锁定'); return reply('绑定已锁定，请在电脑 Pi 执行 `/remote bind`重新获取绑定码。'); }
    const valid = pending && typeof pending.code === 'string' && pending.expiresAt > Date.now()
      && (pending.failures || 0) < BIND_MAX_FAILURES;
    const guess = String(text || '').trim();
    if (!/^\d{6}$/.test(guess)) { this.log('绑定：收到非绑定码消息'); return reply(BIND_HINT); }
    if (!valid) { this.log('绑定：无有效绑定码'); return reply('绑定码无效或已过期。请在电脑 Pi 执行 `/remote bind`重新获取。'); }
    const ok = crypto.timingSafeEqual(Buffer.from(guess), Buffer.from(pending.code.padEnd(6).slice(0, 6)));
    if (!ok) {
      pending.failures = (pending.failures || 0) + 1;
      // Fail closed: if the counter cannot be persisted, burn the code instead of allowing unlimited guesses.
      try { writeJson(file, pending); }
      catch {
        pending.failures = BIND_MAX_FAILURES; this.bindLocked = true; // 进程内锁死，重启前不再受理任何绑定码
        try { fs.rmSync(file, {force: true}); } catch {}
        this.log('绑定：失败计数写入失败，绑定码已作废');
      }
      this.log(`绑定：绑定码错误 ${pending.failures}/${BIND_MAX_FAILURES}`);
      return reply(pending.failures >= BIND_MAX_FAILURES
        ? '错误次数过多，绑定码已作废。请在电脑 Pi 执行 `/remote bind`重新获取。' : '绑定码不正确，请核对电脑上显示的 6 位数字。');
    }
    try { await this.onBind(to); }
    catch { this.log('绑定：写入配置失败'); return reply('电脑端保存绑定失败，请查看 /remote 状态后重试。'); }
    this.config.ownerUserId = to; this.reason = this.connected ? '已连接' : this.reason;
    fs.rmSync(file, {force: true});
    this.log('绑定：已绑定主人');
    // One merged message replaces the separate welcome; mark it sent so greetOnce stays quiet.
    try { writeJson(this.welcomeFile, {key: `${this.config.botId}\n${to}`}); } catch {}
    // Owner is set now, so the durable outbox applies; card failure falls back to the plain text.
    await this.send({card: {...BIND_CARD, task_id: `bind_${Date.now()}`}, fallback: BIND_DONE});
  }
  noteFailure(error) {
    const code = String(error?.code || error?.errcode || '');
    const auth = code === 'WS_AUTH_FAILURE_EXHAUSTED' || error?.name === 'WSAuthFailureError';
    if (auth || /Authentication failed/i.test(error?.message || '')) this.authBlocked = true;
    if (auth) {
      this.connected = false;
      this.fatalError = this.reason = '企微认证失败，请核对 BotID 和 Secret';
    }
    const dns = code === 'ENOTFOUND' || code === 'EAI_AGAIN';
    if (dns) this.dnsFailed = true;
    const kind = this.authBlocked ? '认证' : dns ? 'DNS' : '网络或连接';
    if (auth || kind !== this.failureKind) this.log(auth ? '企微认证失败 WS_AUTH_FAILURE_EXHAUSTED' : '企微' + kind + '异常');
    this.failureKind = kind;
    this.failures = (this.failures || 0) + 1;
    this.offlineAt ||= Date.now();
  }
  async checkLink(now = Date.now()) {
    const woke = now - this.lastTick > 45000;
    this.lastTick = now;
    const blocked = () => this.closed || this.draining || this.authBlocked || this.fatalError ||
      this.kickRetryTimer || !this.mayReconnect();
    if (blocked() || this.probing || (this.connected && !woke)) return;
    let retry = woke;
    if (!this.connected && this.offlineAt) {
      const network = localNetwork();
      retry ||= Boolean(network && network !== this.network);
      this.network = network;
      if (!retry && this.dnsFailed) {
        this.probing = true;
        try {
          const host = new URL(this.config.wsUrl || 'wss://openws.work.weixin.qq.com').hostname;
          await this.lookup(host);
          if (!this.dnsFailed || this.connected) return;
          retry = true;
        } catch { return; }
        finally { this.probing = false; }
      }
    }
    if (!retry || blocked() || (this.client.isConnected && !woke) ||
        now - (this.lastReconnect || 0) < 5000) return;
    this.lastReconnect = now;
    this.dnsFailed = false;
    this.connected = false;
    this.offlineAt ||= Date.now();
    this.log('检测到唤醒或网络恢复，重连企微');
    this.client.disconnect();
    if (!blocked()) this.client.connect();
  }
  start() {
    this.linkTimer = setInterval(() => {
      void this.checkLink().catch(() => this.log('网络恢复检查失败'));
    }, 1500);
    this.linkTimer.unref();
    this.client.connect();
    this.timer = setInterval(() => {
      try { this.sweepMedia(); } catch { this.log('清理过期附件失败'); }
      void this.flush();
    }, 5000);
    this.timer.unref();
  }
  /** 等待串行入站队列与所有并发高优任务完成（用于优雅退出前确保回复已入发件箱）。 */
  async waitIdle() {
    while (true) {
      const pending = [this.inbound, ...this.inflightPriority];
      await Promise.allSettled(pending);
      if (this.inflightPriority.size === 0) break;
    }
  }
  runPriority(task) {
    const p = Promise.resolve()
      .then(task)
      .catch(async () => {
        this.log('高优入站处理失败');
        await this.send('电脑端处理失败；请查询状态后重试。');
      })
      .finally(() => {
        this.inflightPriority.delete(p);
      });
    this.inflightPriority.add(p);
    return p;
  }
  /** Shutdown: refuse new inbound immediately, keep the socket only to flush replies already queued. */
  drain() {
    this.draining = true;
    this.openTextSlot?.close();
    clearTimeout(this.kickRetryTimer); this.kickRetryTimer = null;
    clearTimeout(this.kickStableTimer); this.kickStableTimer = null;
    this.markRestartPending();
  }
  canUpgrade() {
    return this.connected && !this.closed && !this.draining && !this.working &&
      !this.inflightPriority.size && !this.journal?.entries.size && !this.journal?.runs.size &&
      !this.pendingMedia.length && !this.queueFiles().length;
  }
  stop() {
    this.metrics.flush();
    this.closed = true;
    this.openTextSlot?.close();
    clearInterval(this.linkTimer); clearInterval(this.timer); clearTimeout(this.ackTimer);
    clearTimeout(this.kickRetryTimer); this.kickRetryTimer = null;
    clearTimeout(this.kickStableTimer); this.kickStableTimer = null;
    this.client.disconnect();
    this.connected = false;
  }
  // Keep the bounded coalescing timer alive while inbound awaits it. drain/stop closes it early.
  createTextSlot() {
    const transport = this;
    const slot = {
      absorbed: [],
      closed: false,
      waiting: false,
      startedAt: 0,
      timer: null,
      resolve: null,
      absorb(prepared, at, id) {
        if (this.closed) return;
        this.absorbed.push({prepared, at, id});
        if (!this.waiting) return;
        clearTimeout(this.timer);
        const remaining = Math.max(0, transport.maxCoalesceMs - (Date.now() - this.startedAt));
        const delay = Math.min(transport.mediaTailMs, remaining);
        if (delay <= 0) {
          this.close();
          return;
        }
        this.timer = setTimeout(() => this.close(), delay);
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        this.waiting = false;
        clearTimeout(this.timer);
        this.timer = null;
        if (transport.openTextSlot === this) transport.openTextSlot = null;
        const done = this.resolve;
        this.resolve = null;
        done?.();
      },
      wait() {
        if (this.closed) return Promise.resolve();
        return new Promise(resolve => {
          this.waiting = true;
          this.startedAt = Date.now();
          this.resolve = resolve;
          const initial = this.absorbed.length ? transport.mediaTailMs : transport.textCoalesceMs;
          const delay = Math.min(initial, transport.maxCoalesceMs);
          if (delay <= 0) {
            this.close();
            return;
          }
          this.timer = setTimeout(() => this.close(), delay);
        });
      },
    };
    return slot;
  }
  status() {return {connected: this.connected, reason: this.reason, bound: this.bound(), pending: this.queueFiles().length};}
  rememberCard(card) {
    if (!card?.task_id || card.card_type !== 'vote_interaction') return;
    this.cards.delete(card.task_id); this.cards.set(card.task_id, card);
    while (this.cards.size > 100) this.cards.delete(this.cards.keys().next().value);
    try { writeJson(this.cardsFile, [...this.cards]); } catch { this.log('卡片缓存写入失败'); }
  }
  queueFiles() {return fs.readdirSync(this.outDir).filter(f => f.endsWith('.json')).sort();}
  expirePendingMedia(now = Date.now()) {
    const expired = this.pendingMedia.filter(item => now - item.at >= PENDING_MEDIA_TTL_MS);
    if (!expired.length) return 0;
    this.pendingMedia = this.pendingMedia.filter(item => now - item.at < PENDING_MEDIA_TTL_MS);
    for (const item of expired) {
      try { fs.unlinkSync(item.local); }
      catch (error) {
        if (error?.code !== 'ENOENT') this.log('过期附件清理失败，请检查收件目录');
      }
    }
    return expired.length;
  }
  send(message) {
    if (!this.bound()) { this.log('未绑定主人，丢弃待发消息'); return Promise.resolve(false); }
    const packet = typeof message === 'string' ? {text: message} : message;
    if (!packet.text && !packet.card && !packet.file) return Promise.resolve(true);
    const file = path.join(this.outDir, `${Date.now()}-${String(this.sequence++).padStart(8, "0")}-${crypto.randomUUID()}.json`);
    // Explicit fields: never serialize credentials, callbacks or model/context objects.
    const steps = [];
    if (packet.card) steps.push({kind: 'card', card: nativeCard(packet.card), fallback: packet.fallback});
    else steps.push(...markdownSteps(packet.text || '', this.markdownDir));
    if (packet.file) steps.push({kind: 'file', file: packet.file});
    writeJson(file, {recipient: this.config.ownerUserId, steps, cursor: 0, attempts: 0, trace: this.metrics.packet()});
    void this.flush(); return Promise.resolve(true); // true means durably queued, not server-delivered.
  }
  flush() {
    if (!this.connected || this.closed) return Promise.resolve();
    if (this.working) {
      this.flushMore = true;
      return this.flushing;
    }
    this.working = true;
    this.flushing = this.drainOutbox();
    return this.flushing;
  }
  async drainOutbox() {
    try {
      do {
        this.flushMore = false;
        const retryNow = this.retryAfterReconnect;
        this.retryAfterReconnect = false;
        for (const name of this.queueFiles()) {
          if (!this.connected || this.closed) break;
          const file = path.join(this.outDir, name);
          let packet;
          try {
            packet = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!Array.isArray(packet?.steps) || !Number.isInteger(packet.cursor) ||
                packet.cursor < 0 || packet.cursor > packet.steps.length ||
                packet.steps.some(step => !['text','file','card'].includes(step?.kind)))
              throw new SyntaxError('invalid packet');
          } catch (error) {
            if (error instanceof SyntaxError) {
              fs.renameSync(file, file + '.invalid');
              this.log('已隔离损坏的发件记录');
            } else if (error.code !== 'ENOENT') this.log('无法读取发件记录');
            continue;
          }
          if (packet.recipient !== this.config.ownerUserId) continue; // never reroute old owner's results
          if (!retryNow && packet.retryAt > Date.now()) continue;
          const sendStarted = Date.now();
          try {
            for (; packet.cursor < packet.steps.length; packet.cursor++) {
              const step = packet.steps[packet.cursor];
              if (step.kind === 'text') await this.client.sendMessage(packet.recipient, {msgtype: 'markdown', markdown: {content: step.text}});
              if (step.kind === 'card') {
                try {
                  await this.client.sendMessage(packet.recipient, {msgtype: 'template_card', template_card: step.card});
                  this.rememberCard(step.card);
                }
                catch (e) {
                  // errcode/errmsg only: never log card body, recipient or credentials.
                  this.log(`卡片发送失败 type=${step.card?.card_type} errcode=${e?.errcode ?? '-'} errmsg=${String(e?.errmsg ?? e?.message ?? '').slice(0, 200)}`);
                  if (!step.fallback || !this.connected) throw e;
                  // Save the downgrade before sending. Raw card JSON is never shown to the user.
                  packet.steps.splice(packet.cursor, 1, ...markdownSteps(step.fallback, this.markdownDir));
                  writeJson(file, packet); packet.cursor--; continue;
                }
              }
              if (step.kind === 'file') {
                let buffer;
                try {
                  const stat = await fs.promises.stat(step.file);
                  if (!stat.isFile()) throw Object.assign(new Error('not a file'), {code: 'EISDIR'});
                  if (stat.size > 50 * 1024 * 1024) throw Object.assign(new Error('upload limit'), {code: 'EFBIG'});
                  buffer = await fs.promises.readFile(step.file);
                } catch (error) {
                  if (!['ENOENT','ENOTDIR','EISDIR','EACCES','EPERM','EFBIG','ERR_INVALID_ARG_TYPE'].includes(error.code)) throw error;
                  const text = error.code === 'EFBIG' ? '附件超过 50 MiB，请在电脑查看。' : '附件已不存在或无法读取，请回到电脑检查后重新发送。';
                  packet.steps[packet.cursor] = {kind: 'text', text};
                  writeJson(file, packet); packet.cursor--; continue;
                }
                const media = await this.client.uploadMedia(buffer, {type: 'file', filename: path.basename(step.file)});
                await this.client.sendMediaMessage(packet.recipient, 'file', media.media_id);
              }
              writeJson(file, {...packet, cursor: packet.cursor + 1});
            }
            fs.unlinkSync(file);
            this.metrics.ack(packet, sendStarted, true);
          } catch {
            this.metrics.ack(packet, sendStarted, false);
            packet.attempts++; packet.retryAt = Date.now() + Math.min(300000, 2000 * 2 ** Math.min(packet.attempts, 7));
            writeJson(file, packet); this.log('企微发送失败，已保留待重试');
          }
        }
      } while (this.flushMore && this.connected && !this.closed);
    } catch {this.log('发件箱读写失败，请检查运行目录');}
    finally {this.working = false;}
  }
  recoverInbox() {
    if (this.journal || !this.bound() || this.closed) return;
    const journal = this.journal = new Inbox(this.dir, this.config);
    const root = path.resolve(this.config.inboxDir?.replace(/^~(?=\/|$)/, process.env.HOME) || path.join(this.dir, 'inbox'));
    this.pendingMedia = journal.media.filter(m => m?.local && path.dirname(m.local) === root &&
      /^[a-f0-9-]{36}-/.test(path.basename(m.local)) && Number.isFinite(m.at));
    if (journal.damaged) void this.send('上次的入站记录损坏，已隔离。请查看会话，核对上次的消息。');
    if (journal.runs.size) {
      void this.send(`重启前有 ${journal.runs.size} 个手机任务未确认结束，请查看会话，避免重复执行。`);
      journal.runs.clear();
      journal.save();
    }
    const entries = [...journal.entries];
    if (entries.length) {
      for (const [id, e] of entries) this.seen.set(id, e.at);
      writeJson(this.seenFile, [...this.seen]);
      this.inbound = this.inbound.then(async () => {
        for (const [id, entry] of entries) {
          if (this.closed) return;
          if (entries.length === 1 && entry.text && !entry.started && !this.pendingMedia.length &&
              Date.now() - entry.at < PENDING_MEDIA_TTL_MS && this.recoveryKey(entry.text) === entry.route) {
            journal.begin(id);
            try { await this.send(await this.onMessage(entry.text, [], {media: false}, {quote: ''})); }
            catch { await this.send('重启后投递状态不确定，请先查看会话再决定是否重发。'); }
          } else {
            await this.send(entry.started ? '上次有一条消息的执行状态不确定，未重复提交，请查看会话。'
              : '重启时有一条消息尚未投递，无法确认附件或目标，请重新发送。');
          }
          journal.finish(id);
        }
      }).catch(() => this.log('恢复入站消息失败，已保留记录'));
    }
  }
  // Keep a count of accepted but unfinished work, without retaining the prompt.
  trackRun(run) {
    if (!this.journal || this.closed || !run || run.settled) return;
    this.tracked ||= new WeakSet();
    if (this.tracked.has(run)) return;
    this.tracked.add(run);
    this.metrics.accepted(run);
    const id = crypto.randomUUID();
    this.journal.runs.add(id);
    try { this.journal.save(); } catch { this.log('未能记录运行状态'); }
    void run.wait().then(() => {
      if (this.closed) return;
      this.journal.runs.delete(id);
      this.journal.save();
    }).catch(() => this.log('未能更新运行状态'));
  }
  sweepMedia(now = Date.now()) {
    // Never delete a file while a handler may be delivering it.
    if (this.closed || !this.journal || this.journal.entries.size || !this.pendingMedia.length) return;
    const count = this.expirePendingMedia(now);
    if (!count) return;
    this.expiredCount = (this.expiredCount || 0) + count;
    this.journal.media = this.pendingMedia.slice();
    this.journal.save();
  }
  async download(item, dir, owned) {
    const url = new URL(item.url);
    if (url.protocol !== 'https:') throw new Error('invalid media URL');
    const {buffer, filename} = await this.client.downloadFile(item.url, item.aeskey);
    if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('attachment too large');
    const name = (filename || (item.kind === 'image' ? '图片.png' : '附件.bin')).replace(/[\p{Cc}\p{Cf}/\\]/gu, '_').slice(0, 100);
    const local = path.join(dir, crypto.randomUUID() + '-' + name);
    const file = await fs.promises.open(local, 'wx', 0o600);
    owned.add(local);
    try { await file.writeFile(buffer); }
    finally { await file.close(); }
    return {local, name, kind: item.kind, bytes: buffer.length};
  }
  accept(frame, card = false) {
    if (this.closed || this.draining) return;
    const body = frame.body;
    const allowed = this.authorized(body);
    // Record routing decisions, never message text, sender IDs, credentials or URLs.
    this.lastInbound = {at: new Date().toISOString(), kind: card ? 'card' : 'message',
      allowed, ownerMatches: body?.from?.userid === this.config.ownerUserId,
      botMatches: !body?.aibotid || body.aibotid === this.config.botId,
      chatType: ['single', 'group'].includes(body?.chattype) ? body.chattype : 'other',
      hasChatId: Boolean(body?.chatid), hasMessageId: typeof body?.msgid === 'string' && Boolean(body.msgid)};
    this.log(`企微入站 ${JSON.stringify(this.lastInbound)}`);
    const binding = !this.bound() && !card && this.bindable(body);
    if (!allowed && !binding) return;
    const id = frame.body?.msgid;
    if (typeof id !== 'string' || !id) return;
    if (!binding) {
      try { this.recoverInbox(); }
      catch { this.log('入站记录读取失败'); return; }
    }
    const now = Date.now();
    for (const [key, at] of this.seen) if (now - at > 86400000) this.seen.delete(key);
    if (this.seen.has(id)) return;
    if (!binding) {
      const input = card || body.quote ? null : messageParts(body);
      const text = input && !input.media.length ? input.text : '';
      try { this.journal.receive(id, now, text, text ? this.recoveryKey(text) : null); }
      catch { this.log('入站记录写入失败，未执行'); return; }
    }
    this.seen.set(id, now);
    if (this.seen.size > 10000) this.seen.delete(this.seen.keys().next().value);
    try { writeJson(this.seenFile, [...this.seen]); }
    catch {
      this.seen.delete(id);
      this.log('去重记录写入失败，未执行');
      return;
    }
    if (binding) {
      // Never download attachments or reach Pi before an owner exists. Re-check inside the queue:
      // an earlier queued message may have bound someone meanwhile.
      const {text} = messageParts(body);
      this.inbound = this.inbound.then(() => {
        if (!this.bound()) return this.tryBind(body, text);
        // Arrived before the bind finished: never replay (ordering vs. later messages is not guaranteed).
        if (this.authorized(body)) return this.send('绑定已完成，绑定前发送的这条消息未处理，请重新发送。');
      })
        .catch(() => this.log('绑定处理失败'));
      return;
    }
    return this.metrics.enter(card, () => this.dispatchFrame(frame, card, id, now));
  }
  dispatchFrame(frame, card, id, now) {
    const body = frame.body;
    // ACK card clicks immediately, independently of slow history scans/new processes.
    if (card) {
      const event = cardEvent(body.event);
      void this.client.updateTemplateCard(frame,
        disabledSelectionCard(body.event, this.cards.get(event.task_id)))
        .catch(() => this.log('卡片更新失败，继续处理选择'));
      if (this.isPriorityCard(event)) {
        this.runPriority(async () => {
          this.journal.begin(id);
          this.metrics.dispatch();
          const reply = await this.onCard({taskId: event.task_id, optionId: selectedIds(event)[0], optionIds: selectedIds(event), eventKey: event.event_key});
          await this.send(reply);
          if (!this.closed) this.journal.finish(id);
        });
        return;
      }
      this.openTextSlot?.close();
    } else {
      const parts = messageParts(body);
      if (
        parts.text && !parts.media.length && !body.quote
        && this.isPriorityMessage(parts.text)
        && (!this.pendingMedia.length || !this.shouldCoalesceText(parts.text))
      ) {
        this.runPriority(async () => {
          this.journal.begin(id);
          this.metrics.dispatch();
          const reply = await this.onMessage(parts.text, [], {media: false}, {quote: ''});
          await this.send(reply);
          if (!this.closed) this.journal.finish(id);
        });
        return;
      }
    }
    const parts = card ? null : messageParts(frame.body);
    // Download immediately: URLs expire in five minutes, command queue can be slow.
    const prepared = card ? null : this.prepare(frame.body).then(value => ({value}), () => ({error: true}));
    if (!card && !parts.text && parts.media.length && this.openTextSlot && !this.openTextSlot.closed) {
      this.openTextSlot.absorb(prepared, now, id);
      return;
    }
    let slot = null;
    if (!card) {
      this.openTextSlot?.close();
      if (parts.text && !parts.media.length && this.textCoalesceMs > 0 && this.shouldCoalesceText(parts.text)) {
        slot = this.createTextSlot();
        this.openTextSlot = slot;
      }
    }
    this.inbound = this.inbound.then(async () => {
      if (this.closed) return;
      if (card) {
        this.journal.begin(id);
        this.metrics.dispatch();
        const event = cardEvent(frame.body.event);
        const reply = await this.onCard({taskId: event.task_id, optionId: selectedIds(event)[0], optionIds: selectedIds(event), eventKey: event.event_key});
        await this.send(reply); return;
      }
      const result = await prepared;
      if (this.closed) return;
      if (result.error) {await this.send('附件下载失败，本条消息未投递，请重新发送。'); return;}
      const {text, media} = result.value;
      const expiredCount = this.expirePendingMedia() + (this.expiredCount || 0);
      this.expiredCount = 0;
      const expiryNotice = expiredCount
        ? `之前的 ${expiredCount} 个附件已超过 5 分钟并过期，已清理，未与本条消息关联。需要处理它们请重新发送附件和说明文字。`
        : '';
      if (!text && media.length) {
        if (this.pendingMedia.length + media.length > MAX_ATTACHMENTS) {
          for (const m of media) fs.rmSync(m.local, {force: true});
          await this.send('一次最多处理 10 个附件，已保留之前的附件，本次新增附件未接收。');
          return;
        }
        this.pendingMedia.push(...media.map(item => ({...item, at: now})));
        // 多附件会拆成多条入站消息：防抖合并，只回复一条，按暂存总数区分单个/多个。
        if (expiryNotice) this.ackNotice = expiryNotice;
        clearTimeout(this.ackTimer);
        this.ackTimer = setTimeout(() => {
          const n = this.pendingMedia.length, notice = this.ackNotice; this.ackNotice = '';
          if (!n) return;
          const tip = n === 1
            ? '附件已收到，请在 5 分钟内补充说明文字；随后将和该附件一并发送。'
            : `${n} 个附件已收到，请在 5 分钟内补充说明文字；随后将和这 ${n} 个附件一并发送。`;
          void this.send([notice, tip].filter(Boolean).join('\n')).catch(() => this.log('附件确认发送失败'));
        }, 1500);
        this.ackTimer.unref?.();
        return;
      }
      clearTimeout(this.ackTimer);
      if (slot) {
        await slot.wait();
        if (this.closed) return;
      }
      let absorbedMedia = [];
      if (slot?.absorbed.length) {
        const absorbedResults = await Promise.all(slot.absorbed.map(item => item.prepared));
        if (absorbedResults.some(item => item.error)) {
          for (const item of absorbedResults) {
            if (!item.error) {
              for (const m of item.value.media) {
                try {fs.unlinkSync(m.local);}
                catch (error) {if (error?.code !== 'ENOENT') this.log('失败批次附件回滚失败，请检查收件目录');}
              }
            }
          }
          await this.send('附件下载失败，本条消息未投递，请重新发送。');
          return;
        }
        absorbedMedia = absorbedResults.flatMap((item, idx) =>
          item.value.media.map(m => ({...m, at: slot.absorbed[idx].at})));
      }
      if (this.ackNotice) {await this.send(this.ackNotice); this.ackNotice = '';}
      if (!text) {
        await this.send([expiryNotice, '暂不支持这类消息，请发送文字、图片、文件或语音。'].filter(Boolean).join('\n')); return;
      }
      if (expiryNotice) await this.send(expiryNotice);
      const files = [...this.pendingMedia, ...media, ...absorbedMedia];
      if (files.length > MAX_ATTACHMENTS) {
        for (const m of [...media, ...absorbedMedia]) {
          try {fs.unlinkSync(m.local);}
          catch (error) {if (error?.code !== 'ENOENT') this.log('失败批次附件回滚失败，请检查收件目录');}
        }
        await this.send(`一次最多处理 ${MAX_ATTACHMENTS} 个附件，请减少附件后重试。`);
        return;
      }
      const ack = {media: false};
      // Quoted text is used only to route the reply to the quoted session, never forwarded to Pi.
      const quote = body.quote?.msgtype === 'text' ? String(body.quote.text?.content || '') : '';
      if (this.closed) return;
      this.journal.begin(id, files);
      this.metrics.dispatch();
      const reply = await this.onMessage(text, files, ack, {quote});
      if (ack.media) this.pendingMedia = [];
      else if (media.length || absorbedMedia.length) {
        this.pendingMedia.push(...media.map(item => ({...item, at: now})), ...absorbedMedia);
        this.pendingMedia = this.pendingMedia.slice(-MAX_ATTACHMENTS);
      }
      await this.send(reply);
    }).then(() => {
      if (this.closed) return;
      this.journal.media = this.pendingMedia.slice();
      for (const item of slot?.absorbed || []) this.journal.entries.delete(item.id);
      this.journal.finish(id);
    }).catch(async () => {
      this.log('入站处理失败');
      await this.send('电脑端处理失败；消息可能未投递，请查询状态后重试。');
    });
  }
  async prepare(body) {
    const parts = messageParts(body);
    if (parts.media.length > MAX_ATTACHMENTS) throw new Error('too many files');
    const dir = path.resolve(this.config.inboxDir.replace(/^~(?=\/|$)/, process.env.HOME));
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const media = [];
    // 本批独占创建的文件路径。登记时机早于写入完成，任何失败出口都能据此回滚。
    const owned = new Set();
    // 整条消息要么全投递、要么全不投递：中途失败时回滚本批已落盘的文件。
    // 这些文件从未进入 pendingMedia，超时清理覆盖不到，只能在这里删除。
    // 这是异常路径下的尽力回滚，不是崩溃一致性事务：进程被杀、unlink 自身失败等
    // 仍可能留下文件（后者记日志），不应理解为无条件保证。
    const discard = () => {for (const local of owned) {try {fs.unlinkSync(local);}
      catch (error) {if (error?.code !== 'ENOENT') this.log('失败批次附件回滚失败，请检查收件目录');}}};
    try {
      for (const item of parts.media) {
        media.push(await withDownloadSlot(() => {
          if (this.closed) throw new Error('closed');
          return this.download(item, dir, owned);
        }));
        if (this.closed) throw new Error('closed');
      }
    } catch (error) {discard(); throw error;}
    return {text: parts.text, media};
  }
}
