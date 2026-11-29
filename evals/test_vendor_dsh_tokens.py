#!/usr/bin/env python3
"""Tests for scripts/vendor_dsh_tokens.py --check drift detection."""
from __future__ import annotations

import hashlib
import json
import plistlib
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CORE = Path(__file__).resolve().parents[1]
SCRIPT = CORE / 'scripts' / 'vendor_dsh_tokens.py'


def build_asar(files: dict[str, bytes]) -> bytes:
    """Create a minimal valid Electron app.asar archive from {rel_path: bytes}."""
    tree: dict = {'files': {}}
    payload = bytearray()
    for rel, content in files.items():
        parts = [p for p in rel.split('/') if p]
        node = tree
        for folder in parts[:-1]:
            node = node['files'].setdefault(folder, {'files': {}})
        offset = len(payload)
        payload.extend(content)
        node['files'][parts[-1]] = {'size': len(content), 'offset': str(offset)}
    header_json = json.dumps(tree).encode('utf-8')
    string_bytes = header_json
    pad = (4 - (len(string_bytes) % 4)) % 4
    padded_json = string_bytes + b'\x00' * pad
    header = struct.pack('<IIII', 4, len(padded_json) + 8, len(padded_json) + 4, len(string_bytes))
    return header + padded_json + bytes(payload)


def make_fake_app(root: Path, version: str, welcome_css: str | None = None) -> Path:
    app = root / 'DeepSeek Harness.app'
    (app / 'Contents' / 'Resources').mkdir(parents=True, exist_ok=True)
    with (app / 'Contents' / 'Info.plist').open('wb') as handle:
        plistlib.dump({'CFBundleShortVersionString': version}, handle)
    if welcome_css is not None:
        asar_bytes = build_asar({'lib/welcome/welcome.css': welcome_css.encode('utf-8')})
        (app / 'Contents' / 'Resources' / 'app.asar').write_bytes(asar_bytes)
    return app


def make_vendored_css(path: Path, version: str, sheet_sha: str) -> Path:
    path.write_text(
        '/* ============================================================================\n'
        ' * DSH 设计令牌（vendored，勿手改）\n'
        ' *\n'
        f' * 抄的是**你机器上正在跑的那一版**：DeepSeek Harness 桌面端 {version}。\n'
        f' * 来源：该发行版里的 /lib/welcome/welcome.css（sha256 {sheet_sha}）——\n'
        ' * ========================================================================== */\n'
        'body { --dsw-alias-bg-base: rgb(255, 255, 255); }\n',
        encoding='utf-8',
    )
    return path


class VendorDshTokensCheckTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='dsh-tokens-check-'))

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_check(self, *extra: str) -> tuple[int, dict]:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), '--check', *extra],
            capture_output=True,
            text=True,
        )
        data = json.loads(proc.stdout)
        return proc.returncode, data

    def test_headless_ci_without_dsh_installed_exits_zero(self):
        css = make_vendored_css(self.tmp / 'tokens.css', '0.2.2-rc.3', 'a' * 32)
        missing_app = self.tmp / 'NoSuch.app'
        code, data = self.run_check('--app', str(missing_app), '--css', str(css))
        self.assertEqual(code, 0)
        self.assertEqual(data['ok'], True)
        self.assertEqual(data['status'], 'skipped_no_dsh')
        self.assertEqual(data['dsh_installed'], False)
        self.assertEqual(data['drift'], False)
        self.assertEqual(data['vendored_version'], '0.2.2-rc.3')

    def test_in_sync_app_exits_zero(self):
        welcome = 'body { --dsw-alias-bg-base: #fff; }\n'
        sha32 = hashlib.sha256(welcome.encode('utf-8')).hexdigest()[:32]
        css = make_vendored_css(self.tmp / 'tokens.css', '0.2.2-rc.3', sha32)
        app = make_fake_app(self.tmp, '0.2.2-rc.3', welcome)
        code, data = self.run_check('--app', str(app), '--css', str(css))
        self.assertEqual(code, 0)
        self.assertEqual(data['ok'], True)
        self.assertEqual(data['status'], 'in_sync')
        self.assertEqual(data['dsh_installed'], True)
        self.assertEqual(data['drift'], False)
        self.assertEqual(data['version_drift'], False)
        self.assertEqual(data['sheet_sha_drift'], False)

    def test_version_drift_exits_nonzero(self):
        welcome = 'body { --dsw-alias-bg-base: #fff; }\n'
        sha32 = hashlib.sha256(welcome.encode('utf-8')).hexdigest()[:32]
        css = make_vendored_css(self.tmp / 'tokens.css', '0.2.2-rc.3', sha32)
        app = make_fake_app(self.tmp, '0.2.2-rc.9', welcome)
        code, data = self.run_check('--app', str(app), '--css', str(css))
        self.assertNotEqual(code, 0)
        self.assertEqual(data['ok'], False)
        self.assertEqual(data['status'], 'drift')
        self.assertEqual(data['drift'], True)
        self.assertEqual(data['version_drift'], True)
        self.assertEqual(data['installed_version'], '0.2.2-rc.9')
        self.assertEqual(data['vendored_version'], '0.2.2-rc.3')

    def test_welcome_css_hash_drift_exits_nonzero(self):
        old_welcome = 'body { --dsw-alias-bg-base: #fff; }\n'
        new_welcome = 'body { --dsw-alias-bg-base: #fafafa; }\n'
        sha32 = hashlib.sha256(old_welcome.encode('utf-8')).hexdigest()[:32]
        css = make_vendored_css(self.tmp / 'tokens.css', '0.2.2-rc.3', sha32)
        app = make_fake_app(self.tmp, '0.2.2-rc.3', new_welcome)
        code, data = self.run_check('--app', str(app), '--css', str(css))
        self.assertNotEqual(code, 0)
        self.assertEqual(data['ok'], False)
        self.assertEqual(data['status'], 'drift')
        self.assertEqual(data['drift'], True)
        self.assertEqual(data['version_drift'], False)
        self.assertEqual(data['sheet_sha_drift'], True)

    def test_missing_vendored_css_exits_nonzero(self):
        app = make_fake_app(self.tmp, '0.2.2-rc.3', None)
        code, data = self.run_check('--app', str(app), '--css', str(self.tmp / 'missing.css'))
        self.assertNotEqual(code, 0)
        self.assertEqual(data['ok'], False)
        self.assertEqual(data['status'], 'missing_vendored')
        self.assertEqual(data['drift'], True)


if __name__ == '__main__':
    unittest.main()
