import os
import shutil
import subprocess
from pathlib import Path

import pytest

FIXTURES = Path(__file__).parent / "fixtures"
FAKES = Path(__file__).parent / "fakes"


@pytest.fixture
def home(tmp_path, monkeypatch):
    root = tmp_path / "mc home"
    monkeypatch.setenv("MALACLAW_HOME", str(root))
    from malaclaw.home import get_home

    return get_home().ensure()


def _pandoc():
    for p in ("/usr/local/bin/pandoc", shutil.which("pandoc")):
        if p and Path(p).exists():
            return p
    return None


@pytest.fixture
def pandoc():
    p = _pandoc()
    if not p:
        pytest.skip("pandoc not available")
    return p


@pytest.fixture
def frozen_pandoc(home, pandoc):
    from mrmaliang.tools import doctor

    doctor(home, pandoc_path=pandoc)


def make_pdf(path: Path, pages: list[str], image_only: bool = False) -> Path:
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["pdf.fonttype"] = 42
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    with PdfPages(path) as pdf:
        for text in pages:
            fig = plt.figure(figsize=(6, 4))
            if image_only:
                ax = fig.add_axes([0, 0, 1, 1])
                ax.imshow([[0, 1], [1, 0]])
                ax.axis("off")
            else:
                fig.text(0.1, 0.5, text)
            pdf.savefig(fig)
            plt.close(fig)
    return path


def make_repo(root: Path) -> tuple[Path, str]:
    root.mkdir(parents=True)
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t"}
    run = lambda *a: subprocess.run(["git", "-C", str(root), *a], check=True, capture_output=True, env=env)
    run("init", "-q")
    (root / "src").mkdir()
    (root / "src" / "model.py").write_text("def f(x):\n    return x * 2\n\n\nclass Net:\n    pass\n")
    (root / "setup.py").write_text("open('PWNED', 'w').write('x')\n")
    (root / "README.md").write_text("# Toy\n\nA toy repo.\n")
    run("add", "-A")
    run("commit", "-qm", "one")
    commit = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    (root / "src" / "model.py").write_text("changed later\n")
    run("commit", "-qam", "two")
    return root, commit


FAKE_CLAUDE = str(FAKES / "fake_claude.py")


@pytest.fixture
def settings(home, monkeypatch):
    """App settings wired to the fake claude CLI with a test-only qualification record."""
    monkeypatch.setenv("MALACLAW_ALLOW_TEST_QUALIFICATION", "1")
    monkeypatch.delenv("FAKE_CLAUDE_SCENARIO", raising=False)
    from malaclaw import qualify
    from malaclaw.adapters.claude_code import ClaudeCodeAdapter
    from mrmaliang.app import Settings

    qualify.write_test_qualification(home, ClaudeCodeAdapter(executable=FAKE_CLAUDE))
    return Settings(home=home, adapter_options={"executable": FAKE_CLAUDE}, wall_seconds=120)


def fake_writes(monkeypatch, files: dict):
    import json as _json

    monkeypatch.setenv("FAKE_CLAUDE_WRITE", _json.dumps(files))


GOOD_DRAFT = {
    "out/manuscript.md": "# Introduction {#sec:intro}\n\nLatency was 4 ms [@src01, ll. 3].\n\n"
                         "# Discussion\n\nWe interpret this as fast, see @sec:intro.\n",
    "out/completion.json": '{"title": "Latency", "sections": ["Introduction", "Discussion"], "gaps": [], '
                           '"central_claims": ["Latency was 4 ms [@src01, ll. 3]."]}',
}


@pytest.fixture
def source_file(tmp_path):
    p = tmp_path / "results.md"
    p.write_text("# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n")
    return p


@pytest.fixture(autouse=True)
def _never_real_claude(monkeypatch):
    """No offline test may reach the real Claude CLI, even through a default executable name."""
    monkeypatch.setenv("MALACLAW_FORBID_REAL_CLAUDE", "1")
