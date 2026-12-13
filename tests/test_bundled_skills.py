"""Run bundled Python skills against local pages with portable artifact names."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Pages(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.endswith('.js'):
            body = ('const endpoint="/api/' + self.path.split('/')[1] + '/list";').encode()
            content_type = 'application/javascript'
        else:
            body = ('<title>中文 😀</title><script src="/first/index.js"></script>'
                    '<script src="/second/index.js"></script><script src="/third/CON.js"></script>'
                    '<script src="/fourth/a:b.js"></script>'
                    '<form action="/api/forms" method="post"><input name="中文😀"></form>').encode()
            content_type = 'text/html; charset=utf-8'
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class BundledSkillTests(unittest.TestCase):
    def test_utf8_artifacts_and_distinct_windows_safe_chunk_names(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), Pages)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            with tempfile.TemporaryDirectory(prefix='fate skill ') as temp:
                out = Path(temp) / '中文 输出'
                url = f'http://127.0.0.1:{server.server_port}'
                for name in ('harvest_static.py', 'spider_mpa.py'):
                    result = subprocess.run(
                        [sys.executable, '-X', 'warn_default_encoding',
                         str(ROOT / 'skills/api-recon/scripts' / name), url, str(out)],
                        env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
                        capture_output=True, encoding='utf-8', timeout=30)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertNotIn('EncodingWarning', result.stderr)
                self.assertIn('中文 😀', (out / 'index.html').read_text(encoding='utf-8'))
                self.assertIn('中文😀', (out / 'forms.txt').read_text(encoding='utf-8'))
                chunks = list((out / 'js').iterdir())
                self.assertEqual(len(chunks), 4)
                self.assertTrue(all(file.name.startswith('chunk-') and ':' not in file.name for file in chunks))
                endpoints = (out / 'api_static.txt').read_text(encoding='utf-8')
                for name in ('first', 'second', 'third', 'fourth'):
                    self.assertIn(f'/api/{name}/list', endpoints)
        finally:
            server.shutdown()
            server.server_close()
            worker.join()


if __name__ == '__main__':
    unittest.main()
