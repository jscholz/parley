import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';

function parse(path: string) {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
}

test('live wire literals and dispatch names belong to voiceProtocol', () => {
  const codec = 'src/audio/realtime/voiceProtocol.ts';
  const names = new Set<string>();
  const errors: string[] = [];
  function inventory(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'shapes') {
      const shape = (node.initializer as ts.AsExpression).expression as ts.ObjectLiteralExpression;
      for (const prop of shape.properties) names.add((prop.name as ts.Identifier).text);
    }
    ts.forEachChild(node, inventory);
  }
  inventory(parse(codec));
  assert.ok(names.has('live-state'));
  const isType = (n: ts.Node) => ts.isPropertyAccessExpression(n) && n.name.text === 'type'
    || ts.isElementAccessExpression(n) && n.argumentExpression.getText().match(/^['"]type['"]$/);
  for (const dir of ['src/audio/realtime', 'src/capture']) {
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      const path = dir + '/' + file;
      if (!file.endsWith('.ts') || file.endsWith('.test.ts') || path === codec) continue;
      const source = parse(path);
      function visit(node: ts.Node) {
        if (ts.isStringLiteralLike(node) && names.has(node.text)) {
          const p = node.parent;
          if ((ts.isPropertyAssignment(p) && p.name.getText().replace(/['"]/g, '') === 'type')
            || (ts.isBinaryExpression(p) && (isType(p.left) || isType(p.right)))
            || (ts.isCaseClause(p) && isType((p.parent.parent as ts.SwitchStatement).expression))) {
            errors.push(path + ':' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1) + ' ' + node.text);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  assert.deepEqual(errors, []);
});
