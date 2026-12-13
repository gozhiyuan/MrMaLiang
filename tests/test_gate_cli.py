"""Exercise reports using the shipped manifest, without providers or network access."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from mrmaliang import checks, gate_cli, tools
from mrmaliang.contract import manifest_path, report_schema_path
from mrmaliang.paths import LocalPaths
from mrmaliang.provenance import attest
from mrmaliang.sources import load_bundle, prepare_bundle

MANIFEST = json.loads(manifest_path().read_text())
DECLARED = {entry["command"][1]: entry for entry in MANIFEST["validators"]}
ENTRIES = {verb: entry for verb, entry in DECLARED.items() if entry["implemented"]}
SCHEMA = Draft202012Validator(json.loads(report_schema_path().read_text()))
GATES = [verb for verb, entry in ENTRIES.items() if entry["gate"]]


def _argv(verb, project, target):
    paths = {"project": project, "bundle": project / "bundle", "manuscript": project / "manuscript.md",
             "claims": project / "claims.jsonl", "assets": project / "assets", "sources": project / "sources",
             "out_dir": target.with_name(target.stem + "-out"), "report": target}
    return [str(paths[arg[1:-1]]) if arg.startswith("{") else arg for arg in ENTRIES[verb]["command"][1:]]


def _assert_report(verb, target, code, status):
    report = json.loads(target.read_bytes())
    SCHEMA.validate(report)
    assert code == next(int(k) for k, v in MANIFEST["exit_codes"].items() if v == status)
    assert report["operation"] == f"mrmaliang.{verb}" and report["status"] == status
    assert report["check_ids"] and report["findings"]
    assert {finding["id"] for finding in report["findings"]} == set(report["check_ids"])
    assert set(DECLARED[verb]["required_tools"]) <= set(report["tools"])
    writes = "{out_dir}" in DECLARED[verb]["command"]
    # Producers publish outputs only on a pass; gates and doctor never write any.
    assert bool(report["outputs"]) == (writes and status == "pass")
    assert ("delivery" in report) == (not DECLARED[verb]["gate"])
    if not DECLARED[verb]["gate"]:
        if status != "pass":
            assert report["delivery"] == "partial"
        elif not writes:
            assert report["delivery"] == "complete"
    return report


def _run(verb, project, target, status, extra=()):
    code = gate_cli.main([*_argv(verb, project, target), *extra])
    return _assert_report(verb, target, code, status)


@pytest.fixture
def pandoc_stub(tmp_path, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    path = bin_dir / "pandoc"
    # Writes a placeholder for `-o FILE` (render) and an empty AST otherwise (content policy checks).
    path.write_text("#!/bin/sh\ncase \"$1\" in\n  --version) printf 'pandoc 3.14\\nhttps://pandoc.org\\n' ;;\n"
                    "  *) out=; prev=; for a in \"$@\"; do [ \"$prev\" = -o ] && out=$a; prev=$a; done\n"
                    "     if [ -n \"$out\" ]; then printf 'rendered %s\\n' \"$out\" > \"$out\"; else\n"
                    "     printf '{\"blocks\":[],\"meta\":{},\"pandoc-api-version\":[1,23]}\\n'; fi ;;\nesac\n")
    path.chmod(0o755)
    monkeypatch.setenv("PATH", str(bin_dir))
    monkeypatch.delenv("MRMALIANG_HOME", raising=False)
    return path


@pytest.fixture
def project(tmp_path, pandoc_stub):
    root = tmp_path / "project"
    root.mkdir()
    source = Path(__file__).parent / "fixtures" / "paper.md"
    bundle = prepare_bundle([source], root / "bundle")
    attest(LocalPaths(root), "source", "src01", "fixture", bundle.entry("src01").sha256)
    (root / "manuscript.md").write_text("# Survey\n\nSparse attention reduces cost [@src01, ll. 3].\n")
    evidence = [{"source_key": "src01", "locator": "ll. 3"}]
    rows = [{"finding_id": "classify", "obligation": "classify:s:1", "classification": "factual_claim"},
            {"finding_id": "support", "obligation": "support:s:1", "verdict": "supported",
             "explanation": "Verified claim", "evidence": evidence},
            {"finding_id": "cite", "obligation": "cite:1", "verdict": "supported",
             "explanation": "Verified citation", "evidence": evidence}]
    (root / "claims.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows))
    (root / "assets").mkdir()
    (root / "sources").mkdir()
    shutil.copy(source, root / "sources" / "paper.md")
    for verb in GATES[:-1]:
        _run(verb, root, root / "reports" / f"{verb}.json", "pass")
    return root


@pytest.mark.parametrize("verb", ENTRIES)
def test_each_verb_passes_and_writes_deterministic_reports(verb, project, tmp_path):
    first, second = tmp_path / "first.json", tmp_path / "second.json"
    for target in (first, second):
        result = subprocess.run([sys.executable, "-m", "mrmaliang.gate_cli", *_argv(verb, project, target)],
                                capture_output=True, text=True, timeout=45)
        assert result.returncode == 0, result.stderr
        report = _assert_report(verb, target, result.returncode, "pass")
        for row in report["inputs"]:
            root = project if row["name"] == "project" else project / {
                "manuscript": "manuscript.md", "claims": "claims.jsonl",
            }.get(row["name"], row["name"])
            assert row["sha256"] == hashlib.sha256((root / row["path"]).read_bytes()).hexdigest()
        out = target.with_name(target.stem + "-out")
        for row in report["outputs"]:
            assert row["name"] == "out_dir"
            assert row["sha256"] == hashlib.sha256((out / row["path"]).read_bytes()).hexdigest()
    assert first.read_bytes() == second.read_bytes()


@pytest.mark.parametrize(("verb", "rel", "text", "check"), [
    ("validate-bundle", "bundle/text/src01.txt", "tampered\n", "bundle.integrity"),
    ("validate-manuscript", "manuscript.md", "# Draft\n\nTBD [@src01, ll. 9999].\n", "manuscript.structure-and-citations"),
    ("validate-claims", "claims.jsonl", "", "claims.coverage"),
    ("validate-assets", "manuscript.md", "# Draft\n\n{{figure:absent}}\n", "assets.validation"),
    ("validate-readiness", "manuscript.md", "# Changed\n\nOnly the metadata changed.\n", "readiness.validate-manuscript"),
])
def test_gate_failures(verb, rel, text, check, project, tmp_path):
    (project / rel).write_text(text)
    report = _run(verb, project, tmp_path / "report.json", "fail")
    assert any(f["id"] == check and f["severity"] == "error" for f in report["findings"])


@pytest.mark.parametrize("verb", ENTRIES)
def test_bad_arguments_write_invalid_report(verb, project, tmp_path):
    _run(verb, project, tmp_path / "report.json", "invalid", extra=["--unknown"])


@pytest.mark.parametrize("verb", sorted(set(DECLARED) - set(ENTRIES)))
def test_declared_unimplemented_verb_reports_invalid(verb, tmp_path, capsys):
    entry = DECLARED[verb]
    out = tmp_path / "out"
    target = out / "report.json"
    paths = {item["name"]: tmp_path / item["name"] for item in entry["inputs"]}
    paths.update(out_dir=out, report=target)
    args = [str(paths[arg[1:-1]]) if arg.startswith("{") else arg for arg in entry["command"][1:]]

    assert gate_cli.main([verb]) == 2
    assert f"{verb} is declared in validators.json but not implemented" in capsys.readouterr().err
    assert not out.exists()

    # A report inside the output directory is never written, not even for an unimplemented verb.
    assert gate_cli.main(args) == 2
    assert f"{verb} is declared in validators.json but not implemented" in capsys.readouterr().err
    assert not out.exists()

    target = tmp_path / "report.json"
    args[args.index("--report") + 1] = str(target)
    report = _assert_report(verb, target, gate_cli.main(args), "invalid")
    assert report["check_ids"] == ["input.unimplemented"]
    assert report["inputs"] == [] and report["directory_digests"] == []
    message = f"{verb} is declared in validators.json but not implemented in {report['version']}"
    assert report["findings"][0]["message"] == message
    assert message in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize("equals", [False, True])
def test_repeated_input_declines_invalid_report_recovery(project, tmp_path, equals):
    supplied = project / "manuscript.md"
    original = supplied.read_bytes()
    args = _argv("validate-manuscript", project, supplied)
    args[args.index("--manuscript") + 1] = str(tmp_path / "first.md")
    repeat = [f"--manuscript={supplied}"] if equals else ["--manuscript", str(supplied)]
    assert gate_cli.main([*args, *repeat, "--unknown"]) == 2
    assert supplied.read_bytes() == original


def test_repeated_report_declines_invalid_report_recovery(project, tmp_path):
    first, second = tmp_path / "first.json", tmp_path / "second.json"
    args = _argv("validate-manuscript", project, first)
    assert gate_cli.main([*args, f"--report={second}"]) == 2
    assert not first.exists() and not second.exists()


@pytest.mark.parametrize("problem", ["missing", "malformed", "parser"])
def test_startup_failures_write_error_report(project, tmp_path, monkeypatch, problem):
    manifest = tmp_path / "manifest.json"

    def broken_parser(entries):
        raise ValueError("injected parser failure")

    if problem == "parser":
        monkeypatch.setattr(gate_cli, "_parser", broken_parser)
    else:
        if problem == "malformed":
            manifest.write_text("not json")
        monkeypatch.setattr(gate_cli, "manifest_path", lambda: manifest)
    report = _run("validate-manuscript", project, tmp_path / "report.json", "error")
    assert report["check_ids"] == ["run.startup"]
    assert report["tools"] == {"pandoc": None}


def test_startup_failure_preserves_a_supplied_input(project, tmp_path, monkeypatch):
    path = project / "manuscript.md"
    original = path.read_bytes()
    monkeypatch.setattr(gate_cli, "manifest_path", lambda: tmp_path / "missing.json")
    assert gate_cli.main(_argv("validate-manuscript", project, path)) == 4
    assert path.read_bytes() == original


def test_startup_failure_can_report_inside_the_readiness_project(project, tmp_path, monkeypatch):
    monkeypatch.setattr(gate_cli, "manifest_path", lambda: tmp_path / "missing.json")
    report = _run("validate-readiness", project, project / "reports" / "validate-readiness.json", "error")
    assert report["check_ids"] == ["run.startup"]


@pytest.mark.parametrize(("verb", "rel"), [
    ("validate-bundle", "bundle"), ("validate-manuscript", "manuscript.md"),
    ("validate-claims", "claims.jsonl"), ("validate-assets", "assets"), ("validate-readiness", "."),
    ("prepare-sources", "sources"), ("render", "manuscript.md"), ("render", "assets"),
])
def test_missing_input_is_invalid(verb, rel, project, tmp_path):
    path = project / rel
    path.rename(path.with_name(path.name + "-moved"))
    _run(verb, project, tmp_path / "report.json", "invalid")


@pytest.mark.parametrize("verb", ENTRIES)
def test_missing_required_tool_blocks(verb, project, tmp_path, monkeypatch):
    tool = "pandoc" if verb == "doctor" else ENTRIES[verb]["required_tools"][0]
    if tool == "pandoc":
        monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    else:
        import_module = gate_cli.importlib.import_module

        def missing(name):
            if name == tool:
                raise ModuleNotFoundError(name)
            return import_module(name)

        monkeypatch.setattr(gate_cli.importlib, "import_module", missing)
    report = _run(verb, project, tmp_path / "report.json", "blocked")
    assert report["tools"][tool] is None
    assert any(f["id"] == f"env.{tool}" and tool.lower() in f["message"].lower() for f in report["findings"])


@pytest.mark.parametrize("verb", ENTRIES)
def test_unexpected_error_writes_error_report(verb, project, tmp_path, monkeypatch):
    def crash(*args):
        raise RuntimeError("injected failure")

    monkeypatch.setitem(gate_cli.VERBS, verb, crash)
    report = _run(verb, project, tmp_path / "report.json", "error")
    assert report["findings"][-1]["message"] == "RuntimeError: injected failure"


@pytest.mark.parametrize("problem", ["missing", "nonexecutable", "wrapper-target", "timeout", "unreadable", "malformed"])
def test_pandoc_reprobes_and_reports_unusable_path(problem, project, tmp_path, pandoc_stub, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    tool_record = state / "tools.json"
    monkeypatch.setenv("MRMALIANG_HOME", str(state))
    if problem == "wrapper-target":
        wrapper = pandoc_stub.with_name("wrapper")
        wrapper.write_text(f'#!/bin/sh\nexec "{pandoc_stub}" "$@"\n')
        wrapper.chmod(0o755)
        invoked = wrapper
    elif problem == "timeout":
        pandoc_stub.write_text(pandoc_stub.read_text().replace("case", 'if [ ! -e "$0.ready" ]; then /bin/sleep 2; fi\ncase', 1))
        flag = Path(str(pandoc_stub) + ".ready")
        flag.touch()
        invoked = pandoc_stub
    else:
        invoked = pandoc_stub
    tool_record.write_text(json.dumps({"pandoc": {"path": str(invoked), "version": "3.14",
                                                   "sha256": tools.sha_file(invoked)}}))
    target = tmp_path / "report.json"
    _run("validate-manuscript", project, target, "pass")
    culprit = invoked
    if problem in {"missing", "wrapper-target"}:
        pandoc_stub.unlink()
    elif problem == "nonexecutable":
        pandoc_stub.chmod(0o644)
    elif problem == "timeout":
        flag.unlink()
        monkeypatch.setattr(tools, "PROBE_TIMEOUT", 0.1)
    else:
        culprit = tool_record
        if problem == "unreadable":
            tool_record.unlink()
            tool_record.mkdir()
        else:
            tool_record.write_text("{{")
    report = _run("validate-manuscript", project, target, "blocked")
    assert str(culprit) in report["findings"][-1]["message"]


def test_digest_rows_and_checks_survive_a_move(project, tmp_path):
    first_root, other_root = tmp_path / "one" / "same", tmp_path / "two" / "same"
    shutil.copytree(project, first_root)
    shutil.copytree(project, other_root)
    results = []
    for n, root in enumerate((first_root, other_root)):
        target = tmp_path / f"{n}.json"
        report = _run("validate-bundle", root, target, "pass")
        assert report["directory_digests"][0]["path"] == "."
        legacy = checks.run_checks(root, load_bundle(root / "bundle"), None, dest=tmp_path / f"checks-{n}")
        results.append((target.read_bytes(), {name: result.inputs_sha for name, result in legacy.items()}))
    assert results[0] == results[1]


def test_failure_to_write_report_exits_error(project, tmp_path, capsys):
    assert gate_cli.main(_argv("doctor", project, tmp_path)) == 4
    assert "cannot write report" in capsys.readouterr().err


def test_invalid_overlapping_report_does_not_replace_input(project):
    path = project / "manuscript.md"
    original = path.read_bytes()
    assert gate_cli.main(_argv("validate-manuscript", project, path)) == 2
    assert path.read_bytes() == original


def test_readiness_report_inside_project_excludes_itself(project):
    path = project / "reports" / "validate-readiness.json"
    _run("validate-readiness", project, path, "pass")
    first = path.read_bytes()
    _run("validate-readiness", project, path, "pass")
    assert path.read_bytes() == first


def test_readiness_probes_pandoc_after_a_prior_manuscript_pass(project, tmp_path, pandoc_stub, monkeypatch):
    state = LocalPaths(tmp_path)
    state.tools_path.write_text(json.dumps({"pandoc": {"path": str(pandoc_stub), "version": "3.14",
                                                        "sha256": tools.sha_file(pandoc_stub)}}))
    monkeypatch.setenv("MRMALIANG_HOME", str(state.root))
    _run("validate-readiness", project, tmp_path / "before.json", "pass")
    pandoc_stub.unlink()

    blocked = _run("validate-readiness", project, tmp_path / "after.json", "blocked")
    assert blocked["tools"]["pandoc"] is None
    assert any(f["id"] == "env.pandoc" and str(pandoc_stub) in f["message"] for f in blocked["findings"])


@pytest.mark.parametrize(("change", "reason"), [
    ({"version": "0.0.1"}, "mrmaliang version"),
    ({"schema_version": "2.0"}, "schema major"),
    ({"tools": {"pandoc": "1.0"}}, "Pandoc version"),
    ({"tools": {}}, "Pandoc version"),
])
def test_readiness_rejects_prior_pass_with_incompatible_versions(project, tmp_path, change, reason):
    prior = project / "reports" / "validate-manuscript.json"
    previous = json.loads(prior.read_bytes())
    prior.write_text(json.dumps(previous | change))

    report = _run("validate-readiness", project, tmp_path / "readiness.json", "fail")
    assert any(f["id"] == "readiness.validate-manuscript" and "Stale gate report" in f["message"]
               and reason in f["message"] for f in report["findings"])


def test_readiness_accepts_other_minor_versions_of_the_current_schema(project, tmp_path):
    prior = project / "reports" / "validate-manuscript.json"
    previous = json.loads(prior.read_bytes())
    prior.write_text(json.dumps(previous | {"schema_version": "1.99", "extra": True}))
    _run("validate-readiness", project, tmp_path / "readiness.json", "pass")


def test_asset_gate_draws_figures_and_checks_recorded_content(project, tmp_path):
    path = project / "assets" / "figures" / "data"
    path.mkdir(parents=True)
    (project / "manuscript.md").write_text("# Results\n\nSee @fig:data.\n\n{{figure:data}}\n")
    (path / "spec.json").write_text(json.dumps({"kind": "line", "caption": "Measurements", "x": {
        "column": "x", "label": "x", "units": "s"}, "y": {"column": "y", "label": "y", "units": "m"}}))
    (path / "data.csv").write_text("x,y\n1,2\n2,4\n")
    target = tmp_path / "assets.json"
    _run("validate-assets", project, target, "pass")
    assert not (path / "figure.png").exists()

    (path / "render.json").write_text(json.dumps({
        "data_sha": "0" * 64, "spec_sha": tools.sha_file(path / "spec.json"), "output_sha": "1" * 64,
    }))
    report = _run("validate-assets", project, target, "fail")
    assert any("Recorded data_sha does not match" in f["message"] for f in report["findings"])
    (path / "spec.json").write_text("[]")
    _run("validate-assets", project, target, "invalid")


def test_pandoc_cannot_satisfy_the_gate_with_non_ast_json(project, pandoc_stub, tmp_path):
    script = pandoc_stub.read_text().replace('"blocks":[],', '')
    pandoc_stub.write_text(script)
    report = _run("validate-manuscript", project, tmp_path / "report.json", "blocked")
    assert str(pandoc_stub) in report["findings"][-1]["message"]


def test_gate_refuses_a_pass_when_inputs_change_during_a_check(project, tmp_path, monkeypatch):
    original = gate_cli.VERBS["validate-manuscript"]

    def mutate(report, paths, pandoc):
        original(report, paths, pandoc)
        with paths["manuscript"].open("a") as stream:
            stream.write("\nChanged after checking.\n")

    monkeypatch.setitem(gate_cli.VERBS, "validate-manuscript", mutate)
    report = _run("validate-manuscript", project, tmp_path / "report.json", "invalid")
    assert report["findings"][-1]["message"] == "The manuscript input changed during validation"


def test_readiness_report_may_use_a_producer_name_in_the_project_reports(project):
    """Only the four gate reports readiness reads are reserved; producers did not widen that set."""
    _run("validate-readiness", project, project / "reports" / "render.json", "pass")


def test_readiness_reserves_exact_report_filenames(project):
    """Only reports/validate-*.json are read by readiness; other names, even with the same stem, are free."""
    _run("validate-readiness", project, project / "reports" / "validate-bundle.txt", "pass")


def _case_alias(project: Path, link: tuple[str, str] | None) -> bool:
    """On a case-insensitive filesystem (APFS, the macOS default) a case variant already names the same entry.
    Elsewhere `link` (alias, real) is made a symlink stand-in so the test still runs: CI treats a skip as a
    failure. The identity exclusion itself is pinned on any filesystem by
    test_directory_digest_excludes_the_report_by_identity."""
    probe = project.parent / "case-probe"
    probe.mkdir()
    try:
        insensitive = (project.parent / "CASE-PROBE").exists()
    finally:
        probe.rmdir()
    if link is not None and not insensitive:
        (project / link[0]).symlink_to(link[1], target_is_directory=True)
    return insensitive


@pytest.mark.parametrize(("alias", "link"), [
    ("REPORTS/validate-readiness.json", None),
    ("reports/VALIDATE-READINESS.json", None),
    ("../PROJECT/reports/validate-readiness.json", ("../PROJECT", "project")),
])
def test_readiness_report_under_a_case_alias_excludes_itself(project, alias, link):
    """A case variant of the report path names the same report; rerunning through it must not digest the
    report already there. The report is seeded under the canonical spelling first, so the rerun meets an
    existing entry by another name. A case-sensitive filesystem has no stand-in for an alias inside the
    project (a symlink there makes the project invalid, and a final symlink is its own entry, replaced by the
    write), so there the first two cases rerun canonically; the third uses a symlink stand-in outside it."""
    canonical = project / "reports" / "validate-readiness.json"
    _run("validate-readiness", project, canonical, "pass")
    first = canonical.read_bytes()
    insensitive = _case_alias(project, link)
    path = project / alias if insensitive or link is not None else canonical
    assert os.path.samefile(path, canonical)
    report = _run("validate-readiness", project, path, "pass")
    assert canonical.read_bytes() == first
    assert not [row for row in report["inputs"] if "readiness" in row["path"].casefold()]


@pytest.mark.parametrize(("alias", "link"), [
    ("REPORTS/validate-bundle.json", None),
    ("reports/VALIDATE-BUNDLE.json", None),
    ("Manuscript.md", None),
    ("../PROJECT/reports/validate-claims.json", ("../PROJECT", "project")),
    ("../PROJECT/BUNDLE/report.json", ("../PROJECT", "project")),
])
def test_readiness_reserved_entries_are_refused_under_a_case_alias(project, alias, link, capsys):
    """The exact predecessor reports (and other reserved project entries) stay reserved when spelled in
    another case: nothing is written and the reason goes to stderr."""
    _case_alias(project, link)
    before = {path: path.read_bytes() for path in project.rglob("*") if path.is_file()}
    assert gate_cli.main(_argv("validate-readiness", project, project / alias)) == 2
    assert "overlaps a supplied input" in capsys.readouterr().err
    assert {path: path.read_bytes() for path in project.rglob("*") if path.is_file()} == before


def test_directory_digest_excludes_the_report_by_identity(tmp_path):
    """Portable half of the case-alias fix: the excluded report is matched by inode, not by spelling."""
    from mrmaliang.digests import directory_files

    root = tmp_path / "project"
    (root / "reports").mkdir(parents=True)
    (root / "reports" / "readiness.json").write_text("{}\n")
    (root / "kept.md").write_text("kept\n")
    alias = tmp_path / "alias"
    alias.symlink_to(root / "reports")
    assert list(directory_files(root, exclude=alias / "readiness.json")) == ["kept.md"]
    assert list(directory_files(root, exclude=root / "reports" / "readiness.json")) == ["kept.md"]
    assert list(directory_files(root, exclude=tmp_path / "absent.json")) == ["kept.md", "reports/readiness.json"]


@pytest.fixture
def open_umask():
    previous = os.umask(0)
    yield
    os.umask(previous)


@pytest.mark.parametrize("verb", ENTRIES)
def test_reports_are_written_mode_0600(verb, project, tmp_path, open_umask):
    """Every report is private (0600) whatever the umask: passes and recovered invalid reports alike."""
    target = tmp_path / "out" / f"{verb}.json"
    assert gate_cli.main(_argv(verb, project, target)) == 0
    assert target.stat().st_mode & 0o777 == 0o600
    invalid = tmp_path / "out" / f"{verb}-invalid.json"
    assert gate_cli.main([*_argv(verb, project, invalid), "--unknown"]) == 2
    assert json.loads(invalid.read_text())["status"] == "invalid"
    assert invalid.stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("mask", [0o400, 0o777])
def test_reports_are_mode_0600_under_a_restrictive_umask(project, tmp_path, mask):
    """0600 is set on the temp file before it is renamed, so a restrictive umask cannot publish a report its
    reader cannot open (0200 under 0400, 0000 under 0777)."""
    (tmp_path / "out").mkdir()
    target = tmp_path / "out" / "doctor.json"
    previous = os.umask(mask)
    try:
        code = gate_cli.main(_argv("doctor", project, target))
    finally:
        os.umask(previous)
    assert code == 0
    assert target.stat().st_mode & 0o777 == 0o600
    assert json.loads(target.read_text())["status"] == "pass"


def _non_utf8_file(directory: Path) -> None:
    try:
        fd = os.open(os.fsencode(directory) + b"/bad-\xff.md", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError as exc:  # APFS and other filesystems that require UTF-8 names refuse it (EILSEQ)
        pytest.skip(f"this filesystem refuses non-UTF-8 names: {exc}")
    os.close(fd)


@pytest.mark.parametrize(("verb", "rel"), [("validate-bundle", "bundle"), ("validate-readiness", "."),
                                           ("prepare-sources", "sources")])
def test_non_utf8_file_names_are_invalid_not_a_crash(verb, rel, project, tmp_path):
    _non_utf8_file(project / rel)
    report = _run(verb, project, tmp_path / "report.json", "invalid")
    assert "not valid UTF-8" in report["findings"][-1]["message"]
    (tmp_path / "report.json").read_bytes().decode("utf-8")  # the report itself is strict UTF-8


def test_non_utf8_names_reach_the_report_only_as_an_invalid_finding(project, tmp_path, monkeypatch):
    """Portable form of the case above: Linux hands Python a non-UTF-8 name as lone surrogates."""
    from mrmaliang import gate_report

    files = gate_report.directory_files
    monkeypatch.setattr(gate_report, "directory_files",
                        lambda path, exclude=None: {**files(path, exclude), "bad-\udcff.md": "0" * 64})
    report = _run("validate-bundle", project, tmp_path / "report.json", "invalid")
    assert report["findings"][-1]["message"].endswith("cannot be represented in the report: b'bad-\\xff.md'")
    assert "\\udcff" not in (tmp_path / "report.json").read_text()


@pytest.mark.parametrize("extra", [(), ("--unknown",)])
def test_readiness_refuses_a_reserved_path_behind_a_nearer_alias_of_the_project(project, extra, monkeypatch,
                                                                                 capsys):
    """Every ancestor that is the project counts, not just the nearest. A Linux bind mount of the project at
    `assets/nested` makes `assets/nested/review.json` both the allowed `review.json` and the reserved
    `assets/nested/review.json`; it is refused with nothing written. A bind mount needs privileges (and a
    symlink stand-in is resolved away before the check), so the mount is simulated: the real directory
    `assets/nested` reports the project's identity, as the mount would."""
    nested = project / "assets" / "nested"
    nested.mkdir(parents=True)
    real = gate_cli._identity
    monkeypatch.setattr(gate_cli, "_identity", lambda path: real(project) if path == nested else real(path))
    before = {path: path.read_bytes() for path in project.rglob("*") if path.is_file()}
    assert gate_cli.main([*_argv("validate-readiness", project, nested / "review.json"), *extra]) == 2
    # A malformed command line keeps its own message; its recovered report is refused silently.
    reason = "unrecognized arguments" if extra else "overlaps a supplied input"
    assert reason in capsys.readouterr().err
    assert {path: path.read_bytes() for path in project.rglob("*") if path.is_file()} == before


def test_report_locations_include_every_matching_ancestor(tmp_path, monkeypatch):
    """Unit form of the case above with distinct (st_dev, st_ino) pairs, as a bind mount presents them: the
    inner `nested` shares the project's identity, its parent `bundle` does not."""
    root = tmp_path / "project"
    (root / "bundle" / "nested").mkdir(parents=True)
    real = gate_cli._identity
    nested = root / "bundle" / "nested"
    monkeypatch.setattr(gate_cli, "_identity", lambda path: real(root) if path == nested else real(path))
    target = nested / "review.json"
    assert sorted(map(str, gate_cli._locations(target, root))) == ["bundle/nested/review.json", "review.json"]
