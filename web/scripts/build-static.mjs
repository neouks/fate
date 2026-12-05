import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const cli = require.resolve('next/dist/bin/next');

// Next can restart its CLI in an interactive terminal. Give it the real entry
// point as argv[1] so that restart keeps the build command exactly once.
const modules=join(dirname(fileURLToPath(import.meta.url)),'..','node_modules');
const externalModules=lstatSync(modules).isSymbolicLink();
const build = spawn(process.execPath, [cli, 'build', ...(externalModules?['--webpack']:[]), ...process.argv.slice(2)], {
  env: { ...process.env, NEXT_EXPORT: '1' },
  stdio: 'inherit',
});

process.exitCode = await new Promise((resolve, reject) => {
  build.once('error', reject);
  build.once('close', code => resolve(code ?? 1));
});
