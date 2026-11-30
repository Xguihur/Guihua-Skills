'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const checker = path.join(__dirname, 'check-merge.cjs');
const dependencies = process.env.PUSH_TO_ENV_TEST_DEPENDENCY_ROOT;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'push-to-env-test-'));
  t.after(() => {
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(root));
    assert(relative.startsWith('push-to-env-test-') && !relative.includes(path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '--initial-branch=target');
  git('config', 'user.name', 'Skill Test');
  git('config', 'user.email', 'skill-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(root, 'disabled-hooks'));
  fs.writeFileSync(path.join(root, 'baseline.md'), 'baseline\n');
  git('add', '.');
  git('commit', '-m', '基线');
  const base = git('rev-parse', 'HEAD');
  return {
    root, git, base,
    write(name, source) { fs.writeFileSync(path.join(root, name), source); git('add', '--', name); },
    check(dependencyRoot = dependencies || root) {
      const result = spawnSync(process.execPath, [checker, '--repo', root, '--base', base,
        '--dependency-root', dependencyRoot], { encoding: 'utf8', windowsHide: true });
      assert.equal(result.error, undefined);
      return { code: result.status, ...JSON.parse(result.stdout) };
    },
  };
}

test('checks committed changes against target, including filenames with spaces', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"fixture"}\n');
  f.write('notes with spaces.md', 'only documentation\n');
  f.git('commit', '-m', '合并文档');
  const r = f.check();
  assert.equal(r.code, 0);
  assert.deepEqual(r.checked, ['package.json']);
  assert(r.skipped.some(s => s.file === 'notes with spaces.md'));
});

test('rejects malformed package JSON and leftover conflict markers', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":}\n');
  f.write('notes.md', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> source\n');
  const r = f.check();
  assert.equal(r.code, 1);
  assert(r.errors.some(e => e.file === 'package.json'));
  assert(r.errors.some(e => e.message.includes('conflict marker')));
});

test('missing parser is incomplete rather than success', t => {
  const f = fixture(t);
  f.write('module.ts', 'export const valid = 1;\n');
  const r = f.check(f.root);
  assert.equal(r.code, 2);
  assert.equal(r.status, 'incomplete');
});

test('detects duplicate TS imports and duplicate lexical declarations', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('module.ts', "import { x } from './a';\nimport { x } from './a';\nexport { x };\n");
  assert.equal(f.check().code, 1);
  f.write('module.ts', 'const x = 1;\nconst x = 2;\nexport { x };\n');
  assert.equal(f.check().code, 1);
});

test('accepts distinct aliases from one module and legacy decorators', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('module.ts', "import { x } from './a';\nimport { y } from './a';\n@Injectable()\nexport class Service { constructor(@Inject('x') private value: string) {} }\n");
  assert.equal(f.check().code, 0);
  f.write('module.ts', "import type { User } from './types';\nconst User = 'label';\nexport { User };\n");
  assert.equal(f.check().code, 0);
});

test('detects duplicate Vue setup imports and preserves valid Vue', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('View.vue', '<script setup lang="ts">\nimport { ref } from "vue";\nimport { ref } from "vue";\n</script>\n<template><div /></template>\n');
  assert.equal(f.check().code, 1);
  f.write('View.vue', '<script setup lang="ts">\nimport { ref } from "vue";\nconst x = ref(1);\n</script>\n<template><div>{{ x }}</div></template>\n');
  assert.equal(f.check().code, 0);
});

test('detects unresolved index conflicts', t => {
  const f = fixture(t);
  f.write('package.json', '{"name":"base"}\n');
  f.git('commit', '-m', '共同版本');
  f.git('checkout', '-b', 'feature');
  f.write('package.json', '{"name":"feature"}\n');
  f.git('commit', '-m', '功能修改');
  f.git('checkout', 'target');
  f.write('package.json', '{"name":"target"}\n');
  f.git('commit', '-m', '环境修改');
  assert.throws(() => f.git('merge', '--no-edit', 'feature'));
  const r = f.check();
  assert.equal(r.code, 1);
  assert(r.errors.some(e => e.message === 'Unresolved index conflict'));
});

test('resolves imported Vue props with the installed TypeScript parser', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('types.ts', 'export interface Props { label: string }\n');
  f.write('View.vue', '<script setup lang="ts">\nimport type { Props } from "./types";\ndefineProps<Props>();\n</script>\n<template><div>{{ label }}</div></template>\n');
  const r = f.check();
  assert.equal(r.code, 0, JSON.stringify(r));
});

test('reports external Vue scripts as incomplete', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('View.vue', '<script src="./external.js"></script>\n<template><div /></template>\n');
  assert.equal(f.check().code, 2);
});

test('accepts a CommonJS top-level return', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('config.cjs', 'if (process.env.SKIP) return;\nmodule.exports = {};\n');
  assert.equal(f.check().code, 0);
});

test('detects duplicate imports produced by a conflict-free Git merge', { skip: !dependencies }, t => {
  const f = fixture(t);
  f.write('auto.ts', '// imports\n\n// separator\n\n// imports end\nexport const value = 1;\n');
  f.git('commit', '-m', '共同版本');
  f.git('checkout', '-b', 'feature');
  f.write('auto.ts', "import { x } from './a';\n// imports\n\n// separator\n\n// imports end\nexport const value = 1;\n");
  f.git('commit', '-m', '功能增加导入');
  f.git('checkout', 'target');
  f.write('auto.ts', "// imports\n\n// separator\n\n// imports end\nimport { x } from './a';\nexport const value = 1;\n");
  f.git('commit', '-m', '环境增加导入');
  const target = f.git('rev-parse', 'HEAD');
  f.git('merge', '--no-edit', '-m', '合并功能到环境', 'feature');
  assert.equal(f.git('diff', '--name-only', '--diff-filter=U'), '');
  const run = spawnSync(process.execPath, [checker, '--repo', f.root, '--base', target,
    '--dependency-root', dependencies], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 1, run.stdout);
  assert(JSON.parse(run.stdout).errors.some(e => e.file === 'auto.ts'));
});
