#!/usr/bin/env node
'use strict';

// Read-only checks of the complete diff against the pre-merge target commit.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--repo', '--base', '--dependency-root'].includes(argv[i]) || !argv[i + 1]) {
      throw new Error('Usage: check-merge.cjs --repo PATH --base COMMIT [--dependency-root PATH]');
    }
    args[argv[i]] = argv[i + 1];
  }
  if (!args['--repo'] || !args['--base']) throw new Error('--repo and --base are required');
  const started = performance.now();
  const root = fs.realpathSync(args['--repo']);
  const dependencyRoot = path.resolve(args['--dependency-root'] || root);
  const git = (...params) => execFileSync('git', ['-C', root, ...params], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const top = fs.realpathSync(git('rev-parse', '--show-toplevel').trim());
  if (top !== root) throw new Error('--repo must be a Git worktree root');
  const base = git('rev-parse', '--verify', '--end-of-options', `${args['--base']}^{commit}`).trim();
  const result = { status: 'passed', base, checked: [], skipped: [], errors: [], incomplete: [], warnings: [] };
  const unresolved = git('diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean);
  for (const file of unresolved) result.errors.push({ file, message: 'Unresolved index conflict' });
  try {
    git('diff', '--check', base, '--');
  } catch (err) {
    if (err.status !== 2) throw err;
    result.warnings.push(String(err.stdout || err.message).trim());
  }
  const files = git('diff', '--name-only', '--diff-filter=ACMR', '-z', base, '--').split('\0').filter(Boolean);
  const modules = new Map();
  function load(name) {
    if (!modules.has(name)) modules.set(name, require(require.resolve(name, { paths: [dependencyRoot] })));
    return modules.get(name);
  }
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (performance.now() - started > 30000) {
      result.incomplete.push({ message: '30 second syntax budget exceeded', files: files.slice(i) });
      break;
    }
    const absolute = path.resolve(root, file);
    const real = fs.realpathSync(absolute);
    const relative = path.relative(root, real);
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      result.incomplete.push({ file, message: 'Path resolves outside worktree; not followed' });
      continue;
    }
    if (!fs.statSync(real).isFile()) {
      result.skipped.push({ file, reason: 'Not a regular file' });
      continue;
    }
    const buffer = fs.readFileSync(real);
    if (buffer.includes(0)) {
      result.skipped.push({ file, reason: 'Binary file' });
      continue;
    }
    const text = buffer.toString('utf8');
    if (/^(?:<{7}|={7}|>{7}|\|{7})(?: |\r?$)/m.test(text)) {
      result.errors.push({ file, message: 'Possible leftover merge conflict marker; review literal examples manually' });
    }
    const ext = path.extname(file).toLowerCase();
    const isCode = /\.(?:[cm]?[jt]sx?|vue)$/.test(file);
    const isStrictJson = /(?:^|\/)(?:package|package-lock|npm-shrinkwrap)\.json$/.test(file);
    if (!isCode && !isStrictJson) {
      result.skipped.push({ file, reason: 'No syntax checker for this file type; review build impact' });
      continue;
    }
    // Load dependencies separately: missing tools are incomplete checks, not syntax errors.
    let parser;
    try {
      if (isCode) parser = load(ext === '.vue' ? '@vue/compiler-sfc' : '@babel/parser');
    } catch (err) {
      result.incomplete.push({ file, message: err.message.split('\n')[0] });
      continue;
    }
    try {
      if (isStrictJson) {
        JSON.parse(text.replace(/^\uFEFF/, ''));
      } else if (ext === '.vue') {
        const { descriptor, errors } = parser.parse(text, { filename: absolute });
        if (errors.length) throw new Error(errors.map(e => e.message || String(e)).join('; '));
        const blocks = [descriptor.script, descriptor.scriptSetup, descriptor.template].filter(Boolean);
        if (blocks.some(b => b.src || (b.lang && !['js', 'jsx', 'ts', 'tsx', 'html'].includes(b.lang)))) {
          result.incomplete.push({ file, message: 'External or preprocessed Vue block requires project build' });
          continue;
        }
        let script;
        if (descriptor.script || descriptor.scriptSetup) {
          if (typeof parser.registerTS === 'function') parser.registerTS(() => load('typescript'));
          script = parser.compileScript(descriptor, { id: 'merge-check', fs: {
            fileExists: fs.existsSync, readFile: p => fs.readFileSync(p, 'utf8'),
          } });
        }
        if (descriptor.template) {
          const compiled = parser.compileTemplate({
            source: descriptor.template.content, filename: absolute, id: 'merge-check',
            compilerOptions: { bindingMetadata: script?.bindings || {},
              expressionPlugins: /tsx?/.test(descriptor.scriptSetup?.lang || descriptor.script?.lang || '')
                ? ['typescript'] : [] },
          });
          if (compiled.errors.length) throw new Error(compiled.errors.map(e => e.message || String(e)).join('; '));
        }
      } else {
        const plugins = ['decorators-legacy'];
        if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript');
        if (/\.[jt]sx$/.test(file) || /\.[cm]?js$/.test(file)) plugins.push('jsx');
        parser.parse(text, { sourceType: 'unambiguous', plugins, errorRecovery: false,
          allowReturnOutsideFunction: ext === '.cjs' });
      }
      result.checked.push(file);
    } catch (err) {
      if (ext === '.vue' && /Failed to resolve import source|Failed to resolve extends base type|Cannot find module|requires TypeScript/.test(err.message)) {
        result.incomplete.push({ file, message: err.message });
      } else {
        result.errors.push({ file, message: err.message });
      }
    }
  }
  result.elapsedMs = Math.round(performance.now() - started);
  if (result.errors.length) result.status = 'failed';
  else if (result.incomplete.length) result.status = 'incomplete';
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.errors.length ? 1 : result.incomplete.length ? 2 : 0;
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.log(JSON.stringify({ status: 'incomplete', errors: [String(err.stderr || err.message).trim()] }, null, 2));
  process.exitCode = 2;
}
