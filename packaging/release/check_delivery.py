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


def check_archive(archive, platform, starter, version):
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
        required.update({'RELEASE.md', 'packaging/docker/deploy.py', 'packaging/release/online_update.py',
                         'packaging/local/workspace.py', 'packaging/local/database.py', 'packaging/local/node_runtime.py'})
        if starter not in bundle.read('RELEASE.md').decode():
            raise ValueError(f'{archive.name} 启动说明错误')
        for filename, count in [('compose.platform.yaml', 2), ('compose.all-in-one.platform.yaml', 1)]:
            compose = bundle.read(filename).decode()
            if (compose.count(f'platform: {platform}\n') != count or
                    f'ghcr.io/neouks/fate:v{version}}}' not in compose):
                raise ValueError(f'{archive.name} 容器架构或版本错误')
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
            'packaging/local/launcher.mjs', 'packaging/local/linux-build-tools.mjs',
            'packaging/local/artifact-transaction.mjs', 'packaging/docker/Dockerfile',
            'packaging/release/local_update_supervisor.py',
            'packaging/docker/bundle/mcp.json', 'packaging/docker/browser/package-lock.json',
            'skills/playwright-cli/SKILL.md', 'skills/api-recon/SKILL.md',
            'skills/api-recon/scripts/runtime_harvest.js',
        })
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
        expected = {'release-notes.md', 'fate-updater.py'}
        for system in ('windows', 'darwin', 'linux'):
            for arch in ('amd64', 'arm64'):
                name = f'{system}_{arch}.zip'
                expected.update((name, name + '.sha256'))
        if {file.name for file in destination.iterdir()} != expected:
            raise ValueError('发布文件名或数量不正确')
        for target, _, platform, starter in TARGETS:
            check_archive(destination / f'{target}.zip', platform, starter, version)
    print('交付校验完成：6 个双部署 ZIP、6 个校验文件、独立更新器和发布说明。')


if __name__ == '__main__':
    main()
