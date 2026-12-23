import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../packages');

// 只分析包内生产代码的静态依赖。类型引用不参与 JS 模块初始化。
function dependencies(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const edges = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const name = statement.moduleSpecifier?.text;
    if (!name) continue;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings ?? statement.exportClause;
    const typesOnly = statement.isTypeOnly || clause?.isTypeOnly ||
      (!clause?.name && bindings?.elements?.length && bindings.elements.every(item => item.isTypeOnly));
    edges.push({ name, typesOnly });
  }
  return edges;
}

it('包间通过 shared 公共入口共享协议，包内静态运行时依赖无环', () => {
  const graph = new Map();
  for (const pkg of readdirSync(root, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const src = resolve(root, pkg.name, 'src');
    for (const name of readdirSync(src, { recursive: true })) {
      if (!/\.tsx?$/.test(name)) continue;
      const file = resolve(src, name);
      const targets = [];
      for (const edge of dependencies(file)) {
        if (edge.name.startsWith('@ic/')) {
          expect(edge.name, relative(root, file)).toBe('@ic/shared');
          expect(pkg.name, relative(root, file)).not.toBe('shared');
        }
        if (!edge.name.startsWith('.')) continue;
        const target = resolve(dirname(file), edge.name);
        expect(target.startsWith(src + sep), `${relative(root, file)} → ${edge.name}`).toBe(true);
        if (!edge.typesOnly) targets.push(target);
      }
      graph.set(file, targets);
    }
  }

  const visited = new Set();
  const stack = [];
  function visit(file) {
    if (visited.has(file)) return;
    const start = stack.indexOf(file);
    if (start >= 0) {
      const chain = [...stack.slice(start), file].map(path => relative(root, path));
      throw new Error(`循环依赖 ${chain.join(' → ')}`);
    }
    stack.push(file);
    for (const target of graph.get(file) ?? []) visit(target);
    stack.pop();
    visited.add(file);
  }
  for (const file of graph.keys()) visit(file);
});
