"""T09: failed or stale packages are rebuilt safely; good ones are reused only when still valid."""
import json
import os

import pytest

from mrmaliang import app, export, package, tools
from mrmaliang.provenance import attest
from conftest import GOOD_DRAFT, fake_writes


@pytest.fixture
def drafted(settings, source_file, monkeypatch, pandoc):
    tools.doctor(settings.home, pandoc_path=pandoc)
    fake_writes(monkeypatch, GOOD_DRAFT)
    return app.draft(settings, "T09?", [source_file])


class Renderer:
    def __init__(self, result="ok"):
        self.result, self.calls = result, 0

    def __call__(self, home, vdir, fmt, pandoc):
        self.calls += 1
        if self.result == "raise":
            raise RuntimeError("interrupted build")
        (vdir / f"manuscript.{fmt}").write_text("x")
        return self.result


def test_failed_build_is_retried_after_repair(settings, drafted, monkeypatch):
    bad = Renderer("error: engine missing")
    monkeypatch.setattr(package, "_render_format", bad)
    first = package.build(settings, drafted["run_id"])
    assert not first["ok"] and first["formats"]["pdf"].startswith("error")
    good = Renderer("ok")
    monkeypatch.setattr(package, "_render_format", good)
    second = package.build(settings, drafted["run_id"])
    assert good.calls == 2 and second["ok"], second
    assert (second["dir"].parent / "package-prev-1" / "result.json").exists()  # earlier result kept


def test_good_package_reused_until_invalidated(settings, drafted, monkeypatch, source_file):
    r = Renderer("ok")
    monkeypatch.setattr(package, "_render_format", r)
    package.build(settings, drafted["run_id"])
    package.build(settings, drafted["run_id"])
    assert r.calls == 2  # html+pdf once; second build reused
    p = export.current_version(settings.home, drafted["run_id"]) / "package" / "manuscript.md"
    os.chmod(p, 0o644)
    p.write_text("tampered")
    package.build(settings, drafted["run_id"])
    assert r.calls == 4  # corruption forces a rebuild
    import hashlib
    attest(settings.home, "source", "src01", "t", hashlib.sha256(source_file.read_bytes()).hexdigest())
    package.build(settings, drafted["run_id"])
    assert r.calls == 6  # changed assessment forces a rebuild
    data = json.loads(settings.home.tools_path.read_text())
    data["pdf_engine"] = None
    settings.home.tools_path.write_text(json.dumps(data))
    package.build(settings, drafted["run_id"])
    assert r.calls == 8  # changed tool identity forces a rebuild


def test_interrupted_rebuild_preserves_prior_package(settings, drafted, monkeypatch):
    monkeypatch.setattr(package, "_render_format", Renderer("error: x"))
    first = package.build(settings, drafted["run_id"])
    before = (first["dir"] / "package.json").read_text()
    monkeypatch.setattr(package, "_render_format", Renderer("raise"))
    with pytest.raises(RuntimeError):
        package.build(settings, drafted["run_id"])
    assert (first["dir"] / "package.json").read_text() == before
    assert not [p for p in first["dir"].parent.iterdir() if p.name.startswith(".pkg-")]


def test_old_version_uses_its_own_assessment(settings, drafted, monkeypatch):
    revised = {**GOOD_DRAFT, "out/manuscript.md": GOOD_DRAFT["out/manuscript.md"].replace("fast", "rapid"),
               "out/changes.md": "-"}
    fake_writes(monkeypatch, revised)
    assert app.revise(settings, drafted["run_id"], "x")["status"] == "completed"
    monkeypatch.setattr(package, "_render_format", Renderer("ok"))
    old = package.build(settings, drafted["run_id"], version=1)
    v1 = json.loads((drafted["export"] / "export.json").read_text())
    assert old["readiness"]["manuscript_sha"] == v1["manuscript_sha"]
    assert "rapid" not in (old["dir"] / "manuscript.md").read_text()


def test_html_and_pdf_failures_reported_separately(settings, drafted, monkeypatch):
    def r(home, vdir, fmt, pandoc):
        return "ok" if fmt == "html" else "error: no pdf engine"
    monkeypatch.setattr(package, "_render_format", r)
    p = package.build(settings, drafted["run_id"])
    assert p["formats"]["html"] == "ok" and p["formats"]["pdf"].startswith("error")
    assert (p["dir"] / "manuscript.md").exists() and (p["dir"] / "manuscript.source.md").exists()
