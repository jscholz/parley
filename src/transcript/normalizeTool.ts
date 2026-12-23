import type { ActivityTool } from './types.ts';

// Projection visits the whole history, including for length probes. Only
// compute a title when read, and retain just the strings, never parsed JSON.
export class NormalizedTool implements ActivityTool {
  callId: string;
  backendName: string;
  args: unknown;
  result?: unknown;
  durationMs?: number;
  resultTruncated?: boolean;
  resultBytes?: number;
  rowId?: string | number;
  private title?: { name: string; detail: string };

  constructor(call: ActivityTool & { backendName?: string }, result?: { name?: string; value: unknown }) {
    this.callId = call.callId;
    this.backendName = normalizeToolName(result?.name) || (call.backendName ?? normalizeToolName(call.name));
    this.args = call.args;
    this.result = result ? result.value : call.result;
    this.durationMs = call.durationMs;
    this.resultTruncated = call.resultTruncated;
    this.resultBytes = call.resultBytes;
    this.rowId = call.rowId;
  }

  private getTitle() {
    if (!this.title) {
      const args = parseObjectLike(this.args);
      const output = parseObjectLike(this.result);
      const name = this.backendName || inferToolName(args, output);
      this.title = { name, detail: toolSummaryDetail(name, args, output) };
    }
    return this.title;
  }

  get name() { return this.backendName || this.getTitle().name; }
  get detail() { return this.getTitle().detail; }
}

export function normalizeTool(
  call: ActivityTool & { backendName?: string },
  result?: { name?: string; value: unknown },
): NormalizedTool {
  return new NormalizedTool(call, result);
}

function normalizeToolName(name: unknown): string {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'tool' || lower === 'undefined' || lower === '(unknown)') return '';
  return trimmed;
}

function parseObjectLike(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed[0] !== '{' || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function inferToolName(
  args: Record<string, unknown> | null,
  result: Record<string, unknown> | null,
): string {
  for (const key of ['name', 'tool_name', 'skill', 'skill_name']) {
    const name = normalizeToolName(result?.[key]);
    if (name) return name;
  }
  for (const fields of [args, result]) {
    const kind = firstString(fields, ['type', 'kind']);
    if (kind && kind !== 'function_call_output') return kind;
  }
  if (Array.isArray(result?.matches)) return 'search_files';
  if (Array.isArray(result?.results)) return 'search';
  if (recordValue(result, 'job')) return 'cronjob';
  if (result?.success === true && typeof result?.description === 'string' && typeof result?.content === 'string') return 'skill_view';
  return 'tool';
}

function toolSummaryDetail(
  name: string,
  args: Record<string, unknown> | null,
  result: Record<string, unknown> | null,
): string {
  if (name === 'skill_view' || name === 'skill_edit' || name === 'skill_create') {
    return firstString(args, ['name', 'skill', 'skill_name', 'path'])
      || firstString(result, ['name', 'skill', 'skill_name', 'path']);
  }

  if (name === 'gog') {
    return firstString(args, ['description', 'title'])
      || firstString(result, ['description', 'title']);
  }

  if (name === 'cronjob' || recordValue(result, 'job')) {
    return nestedFirstString(result, [
      ['job', 'skill'],
      ['job', 'name'],
      ['skills', 0],
    ]) || firstString(result, ['skill', 'skill_name', 'name', 'title']);
  }

  return firstString(args, [
    'name',
    'path',
    'file',
    'command',
    'query',
    'q',
    'url',
    'title',
  ]) || firstString(result, [
    'description',
    'title',
    'name',
    'path',
    'file',
    'command',
    'query',
    'q',
    'url',
  ]);
}

function nestedFirstString(obj: Record<string, unknown> | null, paths: Array<Array<string | number>>): string {
  for (const path of paths) {
    let cur: unknown = obj;
    for (const part of path) {
      if (cur && typeof cur === 'object') {
        cur = Array.isArray(cur)
          ? (typeof part === 'number' ? cur[part] : undefined)
          : (cur as Record<string, unknown>)[String(part)];
      } else {
        cur = undefined;
      }
    }
    if (typeof cur === 'string' && cur.trim()) return cur.trim();
  }
  return '';
}

function recordValue(obj: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const value = obj?.[key];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(obj: Record<string, unknown> | null, keys: string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}
