#!/usr/bin/env node
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = process.env.LLMPIPE_RELEASE_VERSION?.replace(/^v/, '') || pkg.version;

const outDir = path.join(rootDir, 'dist-bundle');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: { cli: path.join(rootDir, 'src', 'cli.ts') },
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outdir: outDir,
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  outExtension: { '.js': '.mjs' },
  minify: true,
  keepNames: true,
  sourcemap: false,
  mainFields: ['module', 'main'],
  define: {
    'process.env.NODE_ENV': '"production"',
    __LLMPIPE_BUILD_VERSION__: JSON.stringify(version),
  },
  // CJS shims (e.g. React 19 / yoga-layout / signal-exit) need `require` inside ESM bundles
  banner: {
    js: "import { createRequire as __llmpipeCreateRequire } from 'node:module'; const require = __llmpipeCreateRequire(import.meta.url);",
  },
  // Avoid bundling optional React DevTools hook referenced by Ink in dev mode
  external: ['react-devtools-core'],
});

// Ensure executable bit and valid shebang at line 1 of cli.mjs
const cliOut = path.join(outDir, 'cli.mjs');
const rawCli = fs.readFileSync(cliOut, 'utf8');
if (!rawCli.startsWith('#!/usr/bin/env node\n')) {
  const withoutShebang = rawCli.replace(/^#!.*\r?\n/, '');
  fs.writeFileSync(cliOut, `#!/usr/bin/env node\n${withoutShebang}`);
}
fs.chmodSync(cliOut, 0o755);

// Minimal release metadata manifest (used by Node ESM + uninstall ownership verification)
const releasePkg = {
  name: 'llmpipe',
  version,
  type: 'module',
  license: pkg.license || 'MIT',
  bin: { llmpipe: './cli.mjs' },
};
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n');

for (const doc of ['LICENSE', 'README.md', 'README.zh-CN.md', 'COMPLIANCE.md']) {
  const srcPath = path.join(rootDir, doc);
  if (fs.existsSync(srcPath)) {
    fs.copyFileSync(srcPath, path.join(outDir, doc));
  }
}

const files = fs.readdirSync(outDir, { recursive: true }).filter((f) => {
  const full = path.join(outDir, String(f));
  return fs.statSync(full).isFile();
});
const totalBytes = files.reduce((sum, f) => sum + fs.statSync(path.join(outDir, String(f))).size, 0);
console.log(`✓ Bundled llmpipe v${version} -> dist-bundle/ (${files.length} files, ${(totalBytes / 1024).toFixed(1)} KB uncompressed)`);

if (process.argv.includes('--tarball')) {
  const releaseDir = path.join(rootDir, 'dist-release');
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  const tarName = `llmpipe-v${version}.tar.gz`;
  const tarPath = path.join(releaseDir, tarName);
  execFileSync('tar', ['-czf', tarPath, '-C', outDir, '.'], { stdio: 'inherit' });

  const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${sha}  ${tarName}\n`);
  const tarSizeKb = (fs.statSync(tarPath).size / 1024).toFixed(1);
  console.log(`✓ Packaged ${tarName} (${tarSizeKb} KB gzipped, sha256=${sha.slice(0, 12)}...)`);
}
