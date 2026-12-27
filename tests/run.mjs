// Test runner: `node tests/run.mjs` (Node 22.13+; needs `npm install` in
// backend/ and extension/ first). Bundles each *.test.ts with the extension's
// esbuild and runs it on Node's own test runner. Nothing leaves the machine:
// the Worker runs in-process on an in-memory SQLite, and every outside request,
// Claude included, is answered by a fake.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { build } = createRequire(join(here, '../extension/package.json'))('esbuild');
const out = mkdtempSync(join(tmpdir(), 'skfbr-tests-'));
try {
  await build({
    entryPoints: readdirSync(here).filter((f) => f.endsWith('.test.ts')).map((f) => join(here, f)),
    outdir: out,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    loader: { '.sql': 'text' },
    nodePaths: [join(here, '../backend/node_modules')],
  });
  const { status } = spawnSync(
    process.execPath,
    ['--test', '--no-warnings', ...readdirSync(out).map((f) => join(out, f))],
    { stdio: 'inherit' },
  );
  process.exitCode = status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
