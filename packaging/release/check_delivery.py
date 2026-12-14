"""Validate actual release archives without modifying a local installation."""

import ast
import hashlib
import json
from pathlib import Path, PurePosixPath
import stat
import tempfile
from zipfile import ZipFile

from publish_assets import prepare_assets
from release_bundle import SOURCE_FILES, TARGETS, delivery_file


def check_archive(archive, kind, starter, version):
    checksum = archive.with_suffix('.zip.sha256').read_text(encoding='ascii').strip()
    expected = hashlib.sha256(archive.read_bytes()).hexdigest() + '  ' + archive.name
    if checksum != expected:
        raise ValueError(f'校验值不一致：{archive.name}')
    with ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise ValueError(f'ZIP 内容损坏：{archive.name}')
        names = bundle.namelist()
        if len(names) != len(set(names)):
            raise ValueError(f'ZIP 包含重复路径：{archive.name}')
        required = {'compose.platform.yaml', 'compose.all-in-one.platform.yaml'}
        if kind == 'source':
            required.update(SOURCE_FILES)
            required.update({
                'apps/server/src/index.ts', 'apps/server/src/db/sql/schema.sql',
                'apps/server/src/db/defaults/dictionaries.json',
                'apps/server/src/safety/command-review.ts',
                'apps/server/src/safety/task-gate-policy.ts',
                'web/src/app/(main)/system/command-gate/audit-panel.tsx',
                'web/src/app/(main)/system/command-gate/rules-panel.tsx',
                'web/src/lib/task-gate-policy.ts',
                'apps/server/src/agent/fixtures/series-exact/upstream.json',
                'packaging/local/launcher.mjs', 'packaging/docker/Dockerfile',
                'packaging/release/local_update_supervisor.py',
                'packaging/docker/bundle/mcp.json', 'packaging/docker/browser/package-lock.json',
                'skills/playwright-cli/SKILL.md', 'skills/api-recon/SKILL.md',
                'skills/api-recon/scripts/runtime_harvest.js',
            })
        else:
            required.update({starter, 'README.md', 'deploy.py', 'launch.py', 'online_update.py',
                             'docker-compose.yml', 'docker-compose.all-in-one.yml'})
        missing = required - set(names)
        if missing:
            raise ValueError(f'{archive.name} 缺少交付文件：{sorted(missing)}')
        for item in bundle.infolist():
            name = PurePosixPath(item.filename)
            mode = item.external_attr >> 16
            if (name.is_absolute() or '..' in name.parts or '\\' in item.filename or
                    stat.S_IFMT(mode) not in (0, stat.S_IFREG)):
                raise ValueError(f'非法交付路径或文件类型：{item.filename}')
            if item.filename not in SOURCE_FILES and not delivery_file(item.filename):
                raise ValueError(f'包含非交付文件：{item.filename}')
            data = bundle.read(item)
            if name.suffix == '.sh' and (b'\r' in data or mode & 0o111 != 0o111):
                raise ValueError(f'Shell 换行或执行权限错误：{item.filename}')
            if name.suffix == '.bat' and b'\n' in data.replace(b'\r\n', b''):
                raise ValueError(f'Windows 脚本换行错误：{item.filename}')
            if name.suffix == '.py':
                ast.parse(data.decode('utf-8-sig'), filename=item.filename)
        if kind == 'source':
            for file in ('apps/server/package.json', 'web/package.json', 'web/package-lock.json'):
                manifest = json.loads(bundle.read(file))
                if manifest['version'] != version:
                    raise ValueError(f'版本不一致：{file}')
                if file.endswith('package-lock.json') and manifest['packages']['']['version'] != version:
                    raise ValueError('前端锁文件根版本不一致')
    print(f'通过：{archive.name}（{len(names)} 个文件，{archive.stat().st_size:,} 字节）')


def main():
    root = Path(__file__).resolve().parents[2]
    version = json.loads((root / 'apps/server/package.json').read_text(encoding='utf-8'))['version']
    with tempfile.TemporaryDirectory(prefix='fate-delivery-') as folder:
        destination = prepare_assets(root, version, folder)
        for target, _, _, starter in TARGETS:
            for kind in ('source', 'docker'):
                check_archive(destination / f'fate-{kind}-{target}.zip', kind, starter, version)
        if len(list(destination.iterdir())) != 26:
            raise ValueError('发布文件数量不完整')
    print('交付校验完成：12 个 ZIP、12 个校验文件、独立更新器和发布说明。')


if __name__ == '__main__':
    main()
