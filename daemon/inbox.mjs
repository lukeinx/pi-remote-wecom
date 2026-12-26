import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Store only unfinished work. Never persist signed download URLs, keys or raw callbacks.
export function ownerKey(config) {
  return crypto.createHash('sha256').update(JSON.stringify([config.botId, config.ownerUserId])).digest('hex');
}
export class Inbox {
  constructor(dir, config) {
    this.file = path.join(dir, 'inbound-' + ownerKey(config) + '.json');
    this.entries = new Map();
    this.runs = new Set();
    this.media = [];
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(data?.entries) || !Array.isArray(data.media) ||
          !Array.isArray(data.runs ?? []) ||
          data.entries.some(pair => !Array.isArray(pair) || typeof pair[0] !== 'string' ||
            !Number.isFinite(pair[1]?.at) || (pair[1].text != null && typeof pair[1].text !== 'string')) ||
          data.media.some(item => typeof item?.local !== 'string' || !Number.isFinite(item.at))) {
        throw new SyntaxError('invalid journal');
      }
      this.entries = new Map(data.entries);
      this.runs = new Set(data.runs);
      this.media = data.media;
    } catch (e) {
      if (e.code === 'ENOENT') return;
      if (!(e instanceof SyntaxError)) throw e;
      fs.renameSync(this.file, this.file + '.' + crypto.randomUUID() + '.invalid');
      this.damaged = true;
    }
  }
  save() {
    if (!this.entries.size && !this.media.length && !this.runs.size) {
      fs.rmSync(this.file, {force: true});
      return;
    }
    const tmp = this.file + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(tmp, JSON.stringify({entries: [...this.entries], media: this.media, runs: [...this.runs]}), {mode: 0o600});
      fs.renameSync(tmp, this.file);
    } catch (error) {
      try { fs.rmSync(tmp, {force: true}); } catch {}
      throw error;
    }
  }
  receive(id, at, text, route) {
    // A preceding command or media batch may change routing. Only replay an isolated
    // plain message with a stable destination, never an approval or a control command.
    const replay = text && route != null && !this.entries.size && !this.media.length;
    this.entries.set(id, replay ? {at, text, route} : {at});
    try { this.save(); }
    catch (error) { this.entries.delete(id); throw error; }
  }
  begin(id, media = []) {
    const entry = this.entries.get(id);
    this.entries.set(id, {at: entry.at, started: true});
    if (media.length) this.media = [];
    this.save();
  }
  finish(id) {
    this.entries.delete(id);
    this.save();
  }
}

// Limit buffers retained across concurrent callbacks. A slot covers download AND write.
const waiters = [];
let active = 0;
export async function withDownloadSlot(task) {
  if (active < 2) active++;
  else await new Promise(resolve => waiters.push(resolve));
  try { return await task(); }
  finally {
    if (waiters.length) waiters.shift()();
    else active--;
  }
}
