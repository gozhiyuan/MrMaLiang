"""T03 (app level): an interrupted revision resumes from its own saved snapshot."""
import json

from mrmaliang import app, export
from conftest import GOOD_DRAFT, fake_writes
from assets_helpers import make_table

TABLE_PROV = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4"}], "transformations": []}


def test_interrupted_revision_resumes_from_newest_snapshot(settings, source_file, monkeypatch, tmp_path):
    draft_files = dict(GOOD_DRAFT)
    draft_files["out/manuscript.md"] = GOOD_DRAFT["out/manuscript.md"] + "\nSee @tbl:t.\n\n{{table:t}}\n"
    d = make_table(tmp_path / "a", "t", rows="part,n\nA,4\nB,7\n", aggregation=[], provenance=TABLE_PROV)
    for f in d.iterdir():
        draft_files[f"out/assets/tables/t/{f.name}"] = f.read_text()
    fake_writes(monkeypatch, draft_files)
    draft = app.draft(settings, "RR?", [source_file])
    v1_md = (draft["export"] / "manuscript.source.md").read_text()

    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "quota")
    fake_writes(monkeypatch, {"out/manuscript.md": v1_md.replace("as fast", "as quick"),
                              "out/assets/tables/t/table.csv": "part,n\nA,4\nB,7\nC,9\n"})
    rev = app.revise(settings, draft["run_id"], "Use 'quick'.")
    assert (rev["status"], rev["reason"]) == ("blocked", "provider_quota")

    monkeypatch.delenv("FAKE_CLAUDE_SCENARIO")
    fake_writes(monkeypatch, {"out/changes.md": "- quick", "out/completion.json": GOOD_DRAFT["out/completion.json"]})
    done = app.resume(settings, rev["run_id"])
    assert done["status"] == "completed", done
    v = export.current_version(settings.home, draft["run_id"])
    assert v != draft["export"]
    src = (v / "manuscript.source.md").read_text()
    assert "as quick" in src
    assert "C,9" in (v / "assets-source" / "tables" / "t" / "table.csv").read_text() \
        if (v / "assets-source").exists() else "C,9" in (v / "assets" / "tables" / "t" / "table.csv").read_text()
    assert (draft["export"] / "manuscript.source.md").read_text() == v1_md  # original intact
