import { mkdirSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';

export function directories(env) {
  function directory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const real = realpathSync(path);
    if (real === parse(real).root || real === realpathSync(process.cwd())) {
      throw new Error('Refusing filesystem root or process cwd as Pi directory');
    }
    return real;
  }
  const home = directory(resolve(env.PARLEY_PI_HOME?.trim() || join(homedir(), '.parley-pi')));
  const cwd = directory(resolve(env.PI_WORKSPACE?.trim() || join(home, 'workspace')));
  return { home, cwd, dir: directory(join(home, 'sessions')) };
}

export function plain(content) {
  if (typeof content === 'string') return content;
  return content?.filter(b => b.type === 'text').map(b => b.text).join('') ?? '';
}

function messages(manager) {
  const rows = [];
  for (const entry of manager.getBranch()) {
    if (entry.type !== 'message') continue;
    const m = entry.message;
    if (!['assistant', 'user', 'toolResult'].includes(m.role)) continue;
    const row = {
      id: rows.length, object: 'message', role: m.role, content: plain(m.content),
      created_at: Math.floor(m.timestamp / 1000),
    };
    if (m.role === 'toolResult') {
      Object.assign(row, { role: 'tool', tool_name: m.toolName, tool_call_id: m.toolCallId });
    } else if (m.role === 'assistant') {
      const calls = m.content.filter(b => b.type === 'toolCall').map(b => ({
        type: 'function', id: b.id, function: { name: b.name, arguments: JSON.stringify(b.arguments) },
      }));
      if (calls.length) row.tool_calls = JSON.stringify(calls);
    }
    rows.push(row);
  }
  return rows;
}

// Index only Pi-generated file names. Client IDs are opaque, even when they contain slashes.
export class Conversations {
  files = new Map();
  responses = new Map();
  active = new Set();

  constructor({ dir, cwd }) {
    this.dir = dir;
    this.cwd = cwd;
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(dir, file.name);
      const manager = SessionManager.open(path, dir, cwd);
      for (const entry of manager.getBranch()) {
        if (entry.type !== 'custom' || entry.customType !== 'parley') continue;
        const { conversation, response } = entry.data;
        this.files.set(conversation, path);
        if (response) this.responses.set(response, conversation);
      }
    }
  }

  open(id) {
    const file = this.files.get(id);
    if (file) return SessionManager.open(file, this.dir, this.cwd);
    const manager = SessionManager.create(this.cwd, this.dir);
    manager.appendCustomEntry('parley', { conversation: id });
    return manager;
  }

  save(id, manager, response) {
    manager.appendCustomEntry('parley', { conversation: id, response });
    this.files.set(id, manager.getSessionFile());
    if (response) this.responses.set(response, id);
  }

  delete(id) {
    unlinkSync(this.files.get(id));
    this.files.delete(id);
    for (const [response, conversation] of this.responses) {
      if (conversation === id) this.responses.delete(response);
    }
  }

  items(id) {
    return messages(this.open(id));
  }

  list(limit) {
    const result = [];
    for (const id of this.files.keys()) {
      const manager = this.open(id);
      const rows = messages(manager);
      if (!rows.length) continue;
      result.push({
        id, object: 'conversation', created_at: rows[0].created_at,
        metadata: {
          title: manager.getSessionName() ?? '', message_count: rows.length,
          last_active_at: rows.at(-1).created_at,
          first_user_message: rows.find(r => r.role === 'user')?.content.slice(0, 80) ?? null,
        },
      });
    }
    return result.sort((a, b) => b.metadata.last_active_at - a.metadata.last_active_at).slice(0, limit);
  }
}
