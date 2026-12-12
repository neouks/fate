import {lstatSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Inspect first-party build output only. Third-party packages may legitimately
// ship fixtures or schema files; deleting those can break runtime imports.
export function checkArtifact(directory) {
  const rejected = [];
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const file = path.join(folder, name);
      const info = lstatSync(file);
      if (info.isSymbolicLink() ||
          /^(?:node_modules|__tests__|tests|test|coverage|__pycache__|isolated-inventory)$/.test(name) ||
          /(?:^|[._-])(?:test|spec|smoke)(?:[._-]|$)/.test(name) ||
          /^(?:verify-|review-|long-chain-|\.)/.test(name) ||
          /(?:\.(?:log|tmp|temp|bak|swp|pyc|tsbuildinfo)|~)$/.test(name)) {
        rejected.push(relative);
      } else if (info.isDirectory()) {
        visit(file, relative);
      } else if (!info.isFile()) {
        rejected.push(relative);
      }
    }
  }
  visit(directory);
  if (rejected.length) throw new Error(`生产产物包含非交付文件：\n${rejected.join('\n')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkArtifact(path.resolve(process.env.FATE_BUILD_DIR ?? 'dist'));
}
