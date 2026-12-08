import json

import pytest

from mrmaliang import checks
from mrmaliang.sources import RepoSpec, prepare_bundle
from assets_helpers import make_figure, make_table
from conftest import make_repo


@pytest.fixture
def bundle(tmp_path):
    a = tmp_path / "a.md"
    a.write_text("# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\nA: 4 items\nB: 5 items\nTotal: 9 items\n")
    b = tmp_path / "b.md"
    b.write_text("# Other\n\nUnrelated.\n")
    return prepare_bundle([a, b], tmp_path / "b")


PROV = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4"}], "transformations": []}
TPROV = {"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 5-7"}], "transformations": []}


def out_with(tmp_path, md, symbols=None):
    out = tmp_path / "out"
    out.mkdir(exist_ok=True)
    (out / "manuscript.md").write_text(md)
    if symbols is not None:
        (out / "assets").mkdir(exist_ok=True)
        (out / "assets" / "symbols.json").write_text(json.dumps(symbols))
    return out


def run(out, bundle, pandoc=None, tmp_path=None, **kw):
    return checks.run_checks(out, bundle, pandoc, dest=out.parent / "checks", **kw)


def failing(res, name):
    return res[name].failures()


def test_citations_unknown_key_and_range(tmp_path, bundle):
    out = out_with(tmp_path, "# A\n\nOk [@src01, ll. 1-2]. Bad [@ghost]. Far [@src01, ll. 1-99]. B [@src02, ll. 3].\n")
    res = run(out, bundle)
    f = failing(res, "citations")
    assert set(f) == {"cite:2", "cite:3"}
    assert not res["citations"].passed()


def test_citations_unused_is_warning(tmp_path, bundle):
    out = out_with(tmp_path, "# A\n\nOk [@src01, ll. 3].\n")
    res = run(out, bundle)
    assert res["citations"].passed()
    assert res["citations"].items["source:src02"]["severity"] == "warning"


def test_crossrefs_undefined(tmp_path, bundle):
    res = run(out_with(tmp_path, "# A {#sec:a}\n\nSee @fig:none and @sec:a [@src01] [@src02].\n"), bundle)
    assert not res["crossrefs"].passed()
    assert any("fig:none" in v["message"] for v in failing(res, "crossrefs").values())


def test_figures_audited_passes_and_unaudited_fails(tmp_path, bundle):
    out = out_with(tmp_path, "# A {#sec:a}\n\nSee @fig:lat and @fig:raw [@src01] [@src02].\n\n{{figure:lat}}\n\n{{figure:raw}}\n")
    make_figure(out, "lat", provenance=PROV)
    make_figure(out, "raw")
    res = run(out, bundle)
    assert res["figures"].items["fig:lat"]["pass"] is True
    assert res["figures"].items["fig:raw"]["pass"] is False
    assert "undeclared" in res["figures"].items["fig:raw"]["message"]
    assert (out.parent / "checks" / "render" / "fig-lat" / "figure.png").exists()


def test_tables_bad_total(tmp_path, bundle):
    out = out_with(tmp_path, "# A {#sec:a}\n\n@tbl:t @tbl:u [@src01] [@src02].\n\n{{table:t}}\n\n{{table:u}}\n")
    make_table(out, "t", provenance=TPROV)
    make_table(out, "u", rows="part,n\nA,4\nB,5\nTotal,10\n", provenance=TPROV)
    res = run(out, bundle)
    assert res["tables"].items["tbl:t"]["pass"] is True, res["tables"].items["tbl:t"]
    assert res["tables"].items["tbl:u"]["pass"] is False


def test_equations_symbols_and_spot_checks(tmp_path, bundle, pandoc):
    md = "# A {#sec:a}\n\n@eq:e @eq:f [@src01] [@src02].\n\n$$ E = m c^2 $$ {#eq:e}\n\n$$ F = m a_{x} $$ {#eq:f}\n"
    out = out_with(tmp_path, md, symbols={"E": {}, "m": {}, "c": {}, "F": {}})
    (out / "assets" / "checks").mkdir(parents=True)
    (out / "assets" / "checks" / "e.json").write_text(json.dumps(
        {"checks": [{"lhs": "E", "rhs": "m * c**2", "values": {"m": 2, "c": 3, "E": 18}, "tolerance": 1e-9}]}))
    res = run(out, bundle, pandoc)
    assert res["equations"].items["eq:e"]["pass"] is True, res["equations"].items["eq:e"]
    f = res["equations"].items["eq:f"]
    assert f["pass"] is False and "a" in f["message"]
    assert "dimensions not_assessed" in res["equations"].items["eq:e"]["message"]
    (out / "assets" / "checks" / "e.json").write_text(json.dumps(
        {"checks": [{"lhs": "E", "rhs": "m * c**2", "values": {"m": 2, "c": 3, "E": 20}, "tolerance": 1e-9}]}))
    assert run(out, bundle, pandoc)["equations"].items["eq:e"]["pass"] is False


def test_equations_block_without_pandoc(tmp_path, bundle):
    md = "# A {#sec:a}\n\n@eq:e @eq:f [@src01] [@src02].\n\n$$ E = m c^2 $$ {#eq:e}\n\n$$ F = y $$ {#eq:f}\n"
    eqs = run(out_with(tmp_path, md, symbols={"E": {}, "m": {}, "c": {}}), bundle)["equations"]
    assert set(eqs.blockers()) == {"eq:e", "eq:f"} and eqs.exit_code() == 3
    assert "Pandoc" in eqs.items["eq:e"]["message"]


def test_content_math_denylist(tmp_path, bundle):
    md = "# A {#sec:a}\n\n@eq:x [@src01] [@src02].\n\n$$ \\input{/etc/passwd} $$ {#eq:x}\n"
    res = run(out_with(tmp_path, md, symbols={}), bundle)
    assert not res["content"].passed()


@pytest.mark.needs_pandoc
def test_content_raw_html(tmp_path, bundle, pandoc):
    res = run(out_with(tmp_path, "# A\n\nHi <script>x</script> [@src01] [@src02].\n"), bundle, pandoc=pandoc)
    assert not res["content"].passed()
    assert res["content"].status() == "fail" and res["content"].exit_code() == 1


def test_codebase_missing_path(tmp_path):
    root, commit = make_repo(tmp_path / "repo")
    b = prepare_bundle([], tmp_path / "b", repo=RepoSpec(str(root), commit))
    res = run(out_with(tmp_path, "# A\n\nOk [@repo, src/model.py:1-2]. Bad [@repo, nope.py:1].\n"), b)
    assert set(failing(res, "codebase")) == {"cite:2"}


def test_checks_written_and_inputs_sha_stable(tmp_path, bundle):
    out = out_with(tmp_path, "# A\n\nOk [@src01] [@src02].\n")
    a = run(out, bundle)
    b = run(out, bundle)
    assert {k: v.inputs_sha for k, v in a.items()} == {k: v.inputs_sha for k, v in b.items()}
    assert set(a) == {"citations", "crossrefs", "content", "figures", "tables", "equations", "codebase"}
    assert json.loads((tmp_path / "checks" / "citations.json").read_text())["name"] == "citations"


@pytest.mark.parametrize("failure", ["nonzero", "timeout", "oserror", "valueerror"])
def test_pandoc_run_failure_after_probe_blocks_content_and_equations(tmp_path, bundle, pandoc, monkeypatch, failure):
    import subprocess

    from mrmaliang import bounded, tools
    probed = tools.probe(pandoc)
    assert probed.ok
    real = bounded.run

    def flaky(argv, **kw):
        if "--version" in argv:
            return real(argv, **kw)
        if failure == "nonzero":
            return subprocess.CompletedProcess(argv, 2, b"", b"boom")
        if failure == "timeout":
            raise bounded.BoundedTimeout(f"{argv[0]} exceeded 60s")
        if failure == "valueerror":
            raise ValueError("invalid invocation")
        raise PermissionError("denied")

    monkeypatch.setattr(bounded, "run", flaky)
    md = "# A {#sec:a}\n\n@eq:e [@src01] [@src02].\n\n$$ 1 + 1 = 2 $$ {#eq:e}\n"
    res = run(out_with(tmp_path, md), bundle, probed)
    for name, item in (("content", "markdown"), ("equations", "eq:e")):
        assert res[name].exit_code() == 3 and res[name].failures() == {}
        assert res[name].items[item]["status"] == "blocked" and pandoc in res[name].items[item]["message"]
