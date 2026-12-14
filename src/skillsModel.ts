/**
 * @fileoverview Pure helpers for Settings › Skills (no DOM): search and the
 * grouping by category. Shape follows `GET /api/parley/skills`.
 */

export interface Skill {
  name: string;
  description: string;
  category: string;
  enabled: boolean;
  /** user | bundled | hub | external | shared | project | unknown — '' from an older agent. */
  source?: string;
  /** Whether its SKILL.md may be edited from here. */
  editable?: boolean;
}

export function searchSkills(skills: Skill[], query: string): Skill[] {
  const q = query.trim().toLowerCase();
  if (!q) return skills;
  return skills.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
    || s.category.toLowerCase().includes(q));
}

/** Categories in name order (uncategorised last, as "Other"), skills by name inside each. */
export function groupSkills(skills: Skill[]): Array<{ category: string; skills: Skill[] }> {
  const groups = new Map<string, Skill[]>();
  for (const s of skills) {
    const key = s.category || '';
    let bucket = groups.get(key);
    if (!bucket) { bucket = []; groups.set(key, bucket); }
    bucket.push(s);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([category, list]) => ({ category: category || 'Other', skills: [...list].sort((a, b) => a.name.localeCompare(b.name)) }));
}

const SOURCE_LABELS: Record<string, string> = {
  bundled: 'Built in', hub: 'From the hub', external: 'External folder', shared: 'Shared folder', project: 'Project',
};

/** A short tag for a skill that is not the user's own; '' for their own (and for unknown origins). */
export function sourceLabel(source: string | undefined): string {
  return SOURCE_LABELS[source || ''] || '';
}

/** A SKILL.md split into its YAML frontmatter (without the fences) and the body. */
export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return m ? { frontmatter: m[1], body: content.slice(m[0].length) } : { frontmatter: '', body: content };
}
