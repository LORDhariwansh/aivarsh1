import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');
const outDir = path.join(rootDir, '.tmp-test');
const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');

fs.rmSync(outDir, { recursive: true, force: true });

try {
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.api.test.json'], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  execFileSync(process.execPath, ['--test', path.join(outDir, 'tests', 'api.test.js')], {
    cwd: rootDir,
    stdio: 'inherit',
  });
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
