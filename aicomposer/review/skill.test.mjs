import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseIcon } from '../score.mjs';

const skill = new URL('../../.agents/skills/aicomposer/', import.meta.url);
const references = new URL('references/', skill);
const docs = new URL('../../docs/', import.meta.url);
const read = url => readFileSync(url, 'utf8');
const slug = title => title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');

// 跨目录链接也检查目标与锚点，但文档入口不能让技能内的孤立资料通过覆盖检查。
function checkLinks(root, entries) {
  const visited = new Set();
  function visit(url) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    for (const [, href] of read(url).matchAll(/\]\(([^)\s]+)/g)) {
      const target = new URL(href, url);
      if (target.protocol !== 'file:' || target.host) continue;
      const anchor = decodeURIComponent(target.hash.slice(1));
      target.hash = '';
      target.search = '';
      const message = url.pathname + ' → ' + href;
      assert.ok(statSync(target, { throwIfNoEntry: false })?.isFile(), message);
      if (!target.pathname.endsWith('.md')) continue;
      if (anchor) {
        const headings = [...read(target).matchAll(/^#{1,6}[ \t]+(.+)$/gm)];
        assert.ok(headings.some(([, title]) => slug(title) === anchor), message);
      }
      if (target.href.startsWith(root.href)) visit(target);
    }
  }
  for (const entry of entries) visit(new URL(entry, root));
  return visited;
}

test('技能内的本地链接可用，全部参考资料能从 SKILL.md 到达', () => {
  const visited = checkLinks(skill, ['SKILL.md']);
  const dir = fileURLToPath(references);
  for (const name of readdirSync(dir, { recursive: true })) {
    if (name.endsWith('.md')) assert.ok(visited.has(pathToFileURL(join(dir, name)).href), name);
  }
});

test('设计总览、运行手册和 AI 辅助混音文档的本地链接与锚点可用', () => {
  checkLinks(docs, ['design.md', 'handbook.md', 'aicomposer.md']);
});

const rows = read(new URL('versions/V1_Alpha.md', references)).split(/\r?\n/)
  .filter(line => line.startsWith('|')).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));

test('Alpha 音色表完整，编号唯一且与 score 解析一致', () => {
  const ids = [];
  for (const [label] of rows) {
    const match = label.match(/^([BEMV]\d+)\s*·\s*(\d+)$/);
    if (!match) continue;
    const id = Number(match[2]);
    assert.equal(parseIcon(match[1]), id, label);
    ids.push(id);
  }
  assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
});

test('Alpha 三组 Bonus 的代号与图标编号按行对应', () => {
  const expected = new Map([
    ['The Choir', [1, 3, 7, 10, 14]],
    ['The Sailor', [9, 10, 13, 14, 19]],
    ['Santa', [0, 8, 12, 13, 15]],
  ]);
  for (const [name, symbols, numbers] of rows) {
    if (!/^[BEMV]\d、/.test(symbols) || !/^\d+、/.test(numbers)) continue;
    const ids = numbers.split('、').map(Number);
    assert.deepEqual(symbols.split('、').map(parseIcon), ids, name);
    assert.deepEqual(ids.sort((a, b) => a - b), expected.get(name), name);
    expected.delete(name);
  }
  assert.equal(expected.size, 0, [...expected.keys()].join('、'));
});
