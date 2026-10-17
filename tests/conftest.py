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
