import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { groupSkills, searchSkills, sourceLabel, splitFrontmatter } from './skillsModel.ts';

const skill = (name: string, category: string, description = '') => ({ name, description, category, enabled: true });
const all = [skill('gog', 'user-skills', 'Google Workspace CLI'), skill('arxiv', 'research', 'Find papers'), skill('plan', '', 'Write a plan'),
  skill('browser', 'user-skills', 'Drive a browser')];

describe('skills', () => {
  it('searches names, descriptions and categories, ignoring case', () => {
    assert.deepEqual(searchSkills(all, ' GOOGLE ').map((s) => s.name), ['gog']);
    assert.deepEqual(searchSkills(all, 'user-').map((s) => s.name), ['gog', 'browser']);
    assert.deepEqual(searchSkills(all, 'pla').map((s) => s.name), ['plan']);
    assert.equal(searchSkills(all, '').length, 4);
    assert.deepEqual(searchSkills(all, 'zzz'), []);
  });

  it('groups by category in order, uncategorised last', () => {
    assert.deepEqual(groupSkills(all).map((g) => [g.category, g.skills.map((s) => s.name)]),
      [['research', ['arxiv']], ['user-skills', ['browser', 'gog']], ['Other', ['plan']]]);
  });

  it('tags only skills that are not the user\'s own', () => {
    assert.equal(sourceLabel('bundled'), 'Built in');
    assert.equal(sourceLabel('user'), '');
    assert.equal(sourceLabel(undefined), '');
  });

  it('splits frontmatter from the body', () => {
    assert.deepEqual(splitFrontmatter('---\nname: gog\ndescription: x\n---\n\n# gog\n'), { frontmatter: 'name: gog\ndescription: x', body: '\n# gog\n' });
    assert.deepEqual(splitFrontmatter('# no frontmatter\n---\n'), { frontmatter: '', body: '# no frontmatter\n---\n' });
    assert.deepEqual(splitFrontmatter('---\r\nname: a\r\n---\r\nbody'), { frontmatter: 'name: a', body: 'body' });
  });
});
