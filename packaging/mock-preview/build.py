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
    'start.ps1', 'preview.config.example.json', 'build.py',
)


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

    scripts = web.parent / 'packaging' / 'mock-preview'
    if not (scripts / 'npm-preview.mjs').is_file():
        parser.error('Set --source to a Fate checkout containing the Mock preview build scripts.')
    command = ['sh', str(scripts / 'start.sh'), 'build']
    if os.name == 'nt':
        command = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
                   str(scripts / 'start.ps1'), 'build']
    with tempfile.TemporaryDirectory(prefix='fate-mock-build-') as staging_dir:
        site = Path(staging_dir) / 'site'
        subprocess.run(command, env={**os.environ, 'FATE_MOCK_OUTPUT': str(site)}, check=True)
        if not (site / 'dashboard/index.html').is_file():
            raise RuntimeError('Next.js did not export the dashboard into out/.')

        with tempfile.TemporaryDirectory(prefix='.fate-mock-archive-', dir=output.parent) as archive_dir:
            bundle = Path(archive_dir) / output.name
            with ZipFile(bundle, 'w', compression=ZIP_DEFLATED) as archive:
                add_file(archive, web / 'LICENSE', f'{BUNDLE}/LICENSE')
                for name in ('node-checksums.txt', 'mirrors.txt'):
                    add_file(archive, scripts.parent / name, f'{BUNDLE}/{name}')
                for name in RUNTIME_FILES:
                    mode = 0o755 if name in ('start.sh', 'start.command') else 0o644
                    add_file(archive, scripts / name, f'{BUNDLE}/{name}', mode)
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
