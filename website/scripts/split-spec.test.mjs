import assert from 'node:assert/strict';
import test from 'node:test';
import { parts, promote, sections, splitDocument } from './split-spec.mjs';

const href = slug => `/docs/spec-${slug}/`;
const paragraph = (word, count) => Array.from({ length: count }, (_, i) => `${word} ${i}.`).join('\n\n');

test('a section under the budget is one page with its headings moved up', () => {
  const { pages, navigation, index } = splitDocument('Opening.\n\n## 1. Scope (v0.1)\n\nText.\n\n### 1.1 Terms\n\nMore.\n\n## 2. `Identity`\n\nBody.', { href });
  assert.deepEqual(pages.map(page => [page.slug, page.title]), [['1-scope', '1. Scope (v0.1)'], ['2-identity', '2. Identity']]);
  assert.equal(pages[0].content, 'Text.\n\n## 1.1 Terms\n\nMore.');
  assert.equal(pages[0].heading, '1. Scope (v0.1)');
  assert.deepEqual(navigation, [{ kind: 'page', slug: '1-scope' }, { kind: 'page', slug: '2-identity' }]);
  assert.equal(index, 'Opening.\n\n- [1. Scope (v0.1)](/docs/spec-1-scope/)\n- [2. Identity](/docs/spec-2-identity/)');
});

test('a section over the budget publishes its subsections and lists them', () => {
  const body = `## 3. Control\n\nIntro.\n\n### 3.1 First\n\n${paragraph('One', 20)}\n\n#### Detail\n\nDeep.\n\n### 3.2 Second\n\n${paragraph('Two', 20)}`;
  const { pages, navigation, index } = splitDocument(body, { href, budget: 300 });
  assert.deepEqual(pages.map(page => page.slug), ['3-control', '3-1-first', '3-2-second']);
  assert.equal(pages[0].content, 'Intro.\n\nThis section is published one subsection per page:\n\n- [3.1 First](/docs/spec-3-1-first/)\n- [3.2 Second](/docs/spec-3-2-second/)');
  assert.match(pages[1].content, /\n\n## Detail\n\nDeep\.$/);
  assert.deepEqual(navigation, [{ kind: 'group', title: '3. Control', children: ['3-control', '3-1-first', '3-2-second'].map(slug => ({ kind: 'page', slug })) }]);
  assert.match(index, /^- \[3\. Control\]\(\/docs\/spec-3-control\/\)\n {2}- \[3\.1 First\]/);
});

test('a section with no smaller sections continues on numbered parts', () => {
  const { pages } = splitDocument(`## Log\n\n${paragraph('Entry', 40)}`, { href, budget: 200 });
  assert(pages.length > 1);
  assert.deepEqual(pages.slice(0, 2).map(page => page.slug), ['log', 'log-part-2']);
  assert.equal(pages[0].title, `Log (part 1 of ${pages.length})`);
  assert.equal(pages[0].heading, 'Log');
  assert.equal(pages[1].heading, undefined);
  assert.match(pages[0].content, new RegExp(`\\n\\nContinues in \\[Log \\(part 2 of ${pages.length}\\)\\]\\(/docs/spec-log-part-2/\\)\\.$`));
  assert.doesNotMatch(pages.at(-1).content, /Continues in/);
  for (const page of pages) assert(page.content.length <= 200 + 60);
});

test('a cut keeps every line and never falls inside a block', () => {
  const body = ['Lead.', '', '```', 'code', '', 'more code', '```', '', '- item one', '  continued', '', '  still item one', '- item two', '', 'Tail paragraph', 'on two lines.'].join('\n');
  const cut = parts(body, 40);
  assert(cut.length > 1);
  assert.deepEqual(cut.flatMap(part => part.split('\n')).filter(Boolean), body.split('\n').filter(Boolean));
  for (const part of cut) {
    assert.equal(part.split('```').length % 2, 1);
    assert.doesNotMatch(part, /^(  |on two)/);
  }
});

test('a table cut between rows repeats its head', () => {
  const rows = Array.from({ length: 12 }, (_, i) => `| ${i} | row ${i} |`);
  const cut = parts(['| N | Text |', '| --- | --- |', ...rows].join('\n'), 120);
  assert(cut.length > 1);
  for (const part of cut) assert(part.startsWith('| N | Text |\n| --- | --- |\n| '));
  assert.deepEqual(cut.flatMap(part => part.split('\n').slice(2)), rows);
});

test('a body with no place to cut stays whole', () => {
  const body = `\`\`\`\n${'x\n\n'.repeat(100)}\`\`\``;
  assert.deepEqual(parts(body, 50), [body]);
});

test('headings inside code blocks are text', () => {
  const body = 'Before.\n\n```md\n## Not a section\n```\n\n## Real\n\n### Sub\n\n~~~\n### Also text\n~~~';
  assert.deepEqual(sections(body, 2).sections.map(section => section.heading), ['Real']);
  assert.equal(promote('### Sub\n\n~~~\n### Also text\n~~~\n\n#### Deep', 1), '## Sub\n\n~~~\n### Also text\n~~~\n\n### Deep');
});

test('two sections that would share an address are refused', () => {
  assert.throws(() => splitDocument('## Same (v1)\n\nA.\n\n## Same (v2)\n\nB.', { href }), /one address: same/);
});
