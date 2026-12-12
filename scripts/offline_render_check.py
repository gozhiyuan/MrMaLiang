"""Prove standalone `mrmaliang render` sends no network traffic, using real Pandoc and Tectonic.

Run after Tectonic has a warm bundle cache (CI runs it from scripts/install_test.sh after the PDF journey).
A recording loopback proxy is put in the caller's environment, as in the PR #20 re-check repro. Three cases
must send it nothing: an empty cache, a warm cache whose bundle digest is stale (which makes Tectonic 0.17
check the remote digest even with --only-cached), and a fresh copy of the warm cache. A fourth run points
mrmaliang's own offline proxy at the recorder and must record the stale-digest attempt there: that shows the
request goes to the proxy mrmaliang chooses, a loopback port where nothing listens, and never reaches the
network. Prints `offline: ok`, or `offline: skipped` when Tectonic or a warm cache is missing.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from mrmaliang import tools
from mrmaliang.gate_cli import PROXY_VARS

REDIRECT = "import sys; from mrmaliang import gate_cli, tools; tools.OFFLINE_PROXY = sys.argv[1]; " \
           "sys.exit(gate_cli.main(sys.argv[2:]))"


class Recorder:
    def __enter__(self):
        requests = self.requests = []

        class Handler(BaseHTTPRequestHandler):
            def do_CONNECT(self):
                requests.append(f"{self.command} {self.path}")
                self.send_error(502, "records requests and forwards nothing")
            do_GET = do_HEAD = do_CONNECT

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def render(cli: str, root: Path, name: str, cache: Path, redirect: str | None = None) -> tuple[int, dict, list]:
    work = root / name
    (work / "assets").mkdir(parents=True)
    (work / "input.md").write_text("# Synthetic manuscript\n\nOne sentence.\n")
    args = ["render", "--manuscript", str(work / "input.md"), "--assets", str(work / "assets"),
            "--out", str(work / "out"), "--report", str(work / "report.json")]
    with Recorder() as caller:
        env = {**os.environ, "TECTONIC_CACHE_DIR": str(cache), **dict.fromkeys(PROXY_VARS, caller.url)}
        env.pop("NO_PROXY", None)
        env.pop("no_proxy", None)
        env.pop("MRMALIANG_HOME", None)
        argv = [sys.executable, "-c", REDIRECT, redirect, *args] if redirect else [cli, *args]
        result = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=600)
    report = json.loads((work / "report.json").read_text())
    return result.returncode, report, caller.requests


def main(argv: list[str]) -> int:
    cli = argv[0]
    warm = tools.tectonic_cache_dir(dict(os.environ))
    missing = [name for name in ("pandoc", "tectonic") if not shutil.which(name)]
    if not missing and not any(warm.rglob("*")):
        missing.append(f"a warm cache at {warm}")
    if missing:
        caches = sorted(str(p) for p in Path.home().glob(".cache/*")) + sorted(
            str(p) for p in Path.home().glob("Library/Caches/*ectonic*"))
        print(f"offline: skipped (missing {', '.join(missing)}; home caches: {caches})")
        return 0
    print(f"offline: warm Tectonic cache {warm}: {sorted(str(p.relative_to(warm)) for p in warm.iterdir())}")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        empty = root / "empty-cache"
        empty.mkdir()
        stale = root / "stale-cache"
        shutil.copytree(warm, stale)
        locks = list((stale / "bundles" / "hashes").glob("*.lock"))
        for lock in locks:
            lock.write_text("0")
        fresh = root / "fresh-cache"
        shutil.copytree(warm, fresh)
        # The exact outcome per cache (Pandoc 3.14, Tectonic 0.17): an empty cache cannot render offline and is
        # blocked with no PDF; a stale or fresh warm cache renders the PDF from the cache alone.
        expected = {"empty": (3, "blocked", False), "stale": (0, "pass", True), "fresh": (0, "pass", True)}
        for name, cache in (("empty", empty), ("stale", stale), ("fresh", fresh)):
            code, report, requests = render(cli, root, name, cache)
            pdf = any(row["path"] == "manuscript.pdf" for row in report["outputs"])
            print(f"offline {name} cache: exit {code}, status {report['status']}, pdf {pdf}, "
                  f"caller-proxy requests {requests}")
            if requests:
                print(f"FAIL: {name} cache render sent network requests: {requests}")
                return 1
            if (code, report["status"], pdf) != expected[name]:
                want_code, want_status, want_pdf = expected[name]
                print(f"FAIL: {name} cache render gave exit {code}, status {report['status']}, pdf {pdf}; "
                      f"expected exit {want_code}, status {want_status}, pdf {want_pdf}: "
                      f"{report['findings'][-1]['message']}")
                return 1
        if locks:
            with Recorder() as offline:
                code, report, _ = render(cli, root, "stale-redirected", stale, redirect=offline.url)
            print(f"offline stale cache, offline proxy redirected to a recorder: exit {code}, "
                  f"requests {offline.requests}")
            if not offline.requests:
                print("FAIL: Tectonic made no attempt through the offline proxy; the stale case proves nothing")
                return 1
    print("offline: ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
