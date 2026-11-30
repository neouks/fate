"""Build the Fate static mock preview and write a cross-platform ZIP."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

HERE = Path(__file__).resolve().parent
BUNDLE = 'fate-mock-preview'
RUNTIME_FILES = (
    'README.md', 'serve.mjs', 'start.sh', 'start.command', 'start.cmd',
    'preview.config.example.json', 'build.py',
)
BUILD_FILES = ('package.json', 'package-lock.json', 'next.config.mjs', 'tsconfig.json', 'postcss.config.mjs')


def add_file(archive, path, name, mode=0o644):
    info = ZipInfo.from_file(path, name)
    info.compress_type = ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = (0o100000 | mode) << 16
    with path.open('rb') as source, archive.open(info, 'w') as entry:
        shutil.copyfileobj(source, entry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=HERE.parent.parent, help='Fate source checkout')
    parser.add_argument('--output', type=Path, default=Path(f'{BUNDLE}.zip'))
    args = parser.parse_args()
    web = args.source.resolve() / 'web'
    if not (web / 'src/lib/mock/enabled.ts').is_file():
        parser.error('Set --source to the Fate checkout containing web/src/lib/mock/enabled.ts.')
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    node = shutil.which('node')
    npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
    if not node or not npm:
        parser.error('Install Node.js 22 or newer with npm.')
    major = int(subprocess.check_output([node, '-p', 'process.versions.node.split(".")[0]'], text=True))
    if major < 22:
        parser.error('Install Node.js 22 or newer.')
    env = {**os.environ, 'HUSKY': '0', 'NEXT_EXPORT': '1', 'NEXT_PUBLIC_MOCK': '1', 'NEXT_TELEMETRY_DISABLED': '1'}
    for key in ('NEXT_DIST_DIR', 'NEXT_PUBLIC_SSE_BASE', 'NODE_ENV'):
        env.pop(key, None)

    with tempfile.TemporaryDirectory(prefix='fate-mock-build-') as staging_dir:
        staging = Path(staging_dir)
        for name in BUILD_FILES:
            shutil.copy2(web / name, staging / name)
        for name in ('src', 'public'):
            shutil.copytree(web / name, staging / name, ignore=shutil.ignore_patterns('.DS_Store'))
        if os.name != 'nt' and (web / 'node_modules/next/dist/bin/next').is_file():
            (staging / 'node_modules').symlink_to(web / 'node_modules', target_is_directory=True)
        else:
            npm_command = ['cmd.exe', '/d', '/c', 'npm.cmd'] if os.name == 'nt' else [npm]
            subprocess.run([*npm_command, 'ci', '--include=dev', '--no-audit', '--no-fund'],
                           cwd=staging, env=env, check=True)
        subprocess.run([node, str(staging / 'node_modules/next/dist/bin/next'), 'build', '--webpack'],
                       cwd=staging, env=env, check=True)
        site = staging / 'out'
        if not (site / 'dashboard/index.html').is_file():
            raise RuntimeError('Next.js did not export the dashboard into out/.')

        with tempfile.TemporaryDirectory(prefix='.fate-mock-archive-', dir=output.parent) as archive_dir:
            bundle = Path(archive_dir) / output.name
            with ZipFile(bundle, 'w', compression=ZIP_DEFLATED) as archive:
                add_file(archive, web / 'LICENSE', f'{BUNDLE}/LICENSE')
                for name in RUNTIME_FILES:
                    mode = 0o755 if name in ('start.sh', 'start.command') else 0o644
                    add_file(archive, HERE / name, f'{BUNDLE}/{name}', mode)
                for path in sorted(site.rglob('*')):
                    if path.is_file():
                        add_file(archive, path, f'{BUNDLE}/site/{path.relative_to(site).as_posix()}')
            with ZipFile(bundle) as archive:
                if bad_entry := archive.testzip():
                    raise RuntimeError(f'ZIP verification failed: {bad_entry}')
            bundle.replace(output)
    print(output)


if __name__ == '__main__':
    main()
