"""Contract tests for the validator manifest and report schema.

Offline and model-free. The contract is read as plain data from a directory,
the way a consumer such as MalaClaw reads it. CLI and digest integration tests
also exercise the package that ships the contract.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import shutil
import tomllib
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
CONTRACT = ROOT / "src" / "mrmaliang" / "contract"
FIXTURES = ROOT / "tests" / "fixtures" / "contract"

EXIT_TO_STATUS = {0: "pass", 1: "fail", 2: "invalid", 3: "blocked", 4: "error"}
GATES = {f"mrmaliang.{v}" for v in
         ("validate-bundle", "validate-manuscript", "validate-claims", "validate-assets", "validate-readiness")}
PRODUCERS = {f"mrmaliang.{v}" for v in ("prepare-sources", "render", "package", "doctor")}
PLACEHOLDER = re.compile(r"\{([a-z_]+)\}")
EXAMPLES = {
    "directory-digest.json": "pass",
    "pass.json": "pass",
    "fail.json": "fail",
    "blocked.json": "blocked",
    "producer-partial.json": "pass",
}


def _load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


class Contract:
    """A contract directory read as data; links resolve relative to the manifest."""

    def __init__(self, directory: Path):
        self.dir = directory
        self.manifest_file = directory / "validators.json"
        self.manifest = _load(self.manifest_file)
        self.manifest_schema = self._schema(self.manifest["$schema"])
        self.entries = {v["name"]: v for v in self.manifest["validators"]}
        report_paths = {v["report_schema"] for v in self.manifest["validators"]}
        assert len(report_paths) == 1
        self.report_schema = self._schema(report_paths.pop())
        self.exit_codes = {int(k): s for k, s in self.manifest["exit_codes"].items()}

    def _schema(self, rel: str) -> Draft202012Validator:
        assert not Path(rel).is_absolute() and "://" not in rel, rel
        schema = _load(self.manifest_file.parent / rel)
        Draft202012Validator.check_schema(schema)
        return Draft202012Validator(schema)

    def disposition(self, exit_code: int | None, report_text: str | None) -> str:
        """Reference reading of the contract: what a consumer records for one run.

        exit_code is None on a timeout. Anything outside the exit_codes table,
        a missing, malformed or invalid report, an unknown major version, or a
        status that disagrees with the exit code is "error".
        """
        if exit_code is None or exit_code not in self.exit_codes or report_text is None:
            return "error"
        try:
            report = json.loads(report_text)
        except ValueError:
            return "error"
        if not self.report_schema.is_valid(report):
            return "error"
        if report["status"] != self.exit_codes[exit_code]:
            return "error"
        return report["status"]


@pytest.fixture(scope="module")
def contract():
    return Contract(CONTRACT)


def _example(name: str) -> dict:
    return _load(CONTRACT / "examples" / name)


# --- the contract is pure, relocatable data ---------------------------------

def test_contract_dir_holds_only_data_besides_the_accessor():
    files = {p.relative_to(CONTRACT).as_posix() for p in CONTRACT.rglob("*")
             if p.is_file() and "__pycache__" not in p.parts}
    code = {f for f in files if not f.endswith(".json")}
    assert code == {"__init__.py"}


def test_contract_works_from_a_vendored_copy(tmp_path):
    vendored = tmp_path / "vendor" / "mrmaliang-contract"
    shutil.copytree(CONTRACT, vendored, ignore=shutil.ignore_patterns("*.py", "__pycache__"))
    copy_ = Contract(vendored)
    assert copy_.manifest_schema.is_valid(copy_.manifest)
    for name in EXAMPLES:
        assert copy_.report_schema.is_valid(_load(vendored / "examples" / name))


def test_schemas_have_no_absolute_links():
    for path in (CONTRACT / "schemas").glob("*.json"):
        schema = _load(path)
        assert "$id" not in schema, path.name
        refs = re.findall(r'"\$ref":\s*"([^"]+)"', path.read_text(encoding="utf-8"))
        assert all(r.startswith("#") for r in refs), (path.name, refs)


def test_accessor_finds_the_shipped_contract():
    from mrmaliang import contract as accessor

    assert accessor.manifest_path() == CONTRACT / "validators.json"
    assert accessor.report_schema_path().is_file()
    assert accessor.manifest_schema_path().is_file()


# --- manifest ---------------------------------------------------------------

def test_manifest_matches_its_schema(contract):
    errors = list(contract.manifest_schema.iter_errors(contract.manifest))
    assert not errors, [e.message for e in errors]


def test_manifest_has_one_exit_code_table(contract):
    assert contract.exit_codes == EXIT_TO_STATUS
    assert all("exit_codes" not in v for v in contract.entries.values())


def test_manifest_lists_planned_gates_and_producers(contract):
    assert len(contract.entries) == len(contract.manifest["validators"]), "duplicate names"
    assert set(contract.entries) == GATES | PRODUCERS
    assert {n for n, v in contract.entries.items() if v["gate"]} == GATES
    assert {n for n, v in contract.entries.items() if v["implemented"]} == GATES | {
        "mrmaliang.doctor", "mrmaliang.prepare-sources", "mrmaliang.render"}
    # package is entangled with MalaClaw Home paths and stays declared for a later phase.
    assert contract.entries["mrmaliang.package"]["implemented"] is False
    assert all(v["network"] is False for v in contract.entries.values())


def test_report_schema_operation_lists_match_the_manifest(contract):
    defs = contract.report_schema.schema["$defs"]
    assert set(defs["gate_operations"]["enum"]) == {n for n, v in contract.entries.items() if v["gate"]}
    assert set(defs["producer_operations"]["enum"]) == {n for n, v in contract.entries.items() if not v["gate"]}


def test_manifest_commands_use_declared_placeholders(contract):
    for name, v in contract.entries.items():
        argv = v["command"]
        assert argv[1] == name.removeprefix("mrmaliang."), name
        used = {m for arg in argv for m in PLACEHOLDER.findall(arg)}
        declared = {i["name"] for i in v["inputs"]}
        assert "report" in used, name
        assert used - {"report", "out_dir"} == declared, name
        if v["gate"]:
            assert "out_dir" not in used, f"gate {name} must not write outputs"


def test_implemented_entries_name_an_installed_script(contract):
    scripts = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["scripts"]
    for name, v in contract.entries.items():
        if v["implemented"]:
            assert v["command"][0] in scripts, f"{name}: {v['command'][0]} is not a [project.scripts] entry"


def test_implemented_manifest_and_cli_verbs_match(contract):
    from importlib import import_module

    scripts = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["scripts"]
    module, function = scripts["mrmaliang"].split(":")
    cli = import_module(module)
    assert callable(getattr(cli, function))
    entries = {v["command"][1]: v for v in contract.entries.values() if v["implemented"]}
    assert set(entries) == set(cli.VERBS)
    assert cli.STARTUP_TOOLS == {
        **{verb: tuple(entry["required_tools"]) for verb, entry in entries.items() if verb != "doctor"},
        "doctor": tuple(sorted({tool for entry in entries.values() for tool in entry["required_tools"]})),
    }
    parser = cli._parser(entries)
    for verb, entry in entries.items():
        args = parser.parse_args([part.replace("{", "/").replace("}", "") for part in entry["command"][1:]])
        assert args.verb == verb and args.report == Path("/report")
        for item in entry["inputs"]:
            assert getattr(args, item["name"]) == Path("/", item["name"])
        if "{out_dir}" in entry["command"]:
            assert args.out_dir == Path("/out_dir") and verb in cli.PRODUCERS
        assert callable(cli.VERBS[verb])
    assert {verb for verb, entry in entries.items() if not entry["gate"]} == cli.NOT_GATES


def test_manifest_schema_rejects_a_bad_exit_code_table(contract):
    bad = copy.deepcopy(contract.manifest)
    bad["exit_codes"]["1"] = "pass"
    assert not contract.manifest_schema.is_valid(bad)


def test_manifest_schema_rejects_an_undotted_name(contract):
    bad = copy.deepcopy(contract.manifest)
    bad["validators"][0]["name"] = "validate-bundle"
    assert not contract.manifest_schema.is_valid(bad)


# --- reports ----------------------------------------------------------------

@pytest.mark.parametrize("name", sorted(EXAMPLES))
def test_example_reports_match_schema_and_manifest(name, contract):
    report = _example(name)
    errors = list(contract.report_schema.iter_errors(report))
    assert not errors, [e.message for e in errors]
    assert report["status"] == EXAMPLES[name]
    entry = contract.entries[report["operation"]]
    # Every finding names a check that ran.
    assert {f["id"] for f in report["findings"]} <= set(report["check_ids"])
    # The tools map lists at least the entry's required tools.
    assert set(entry["required_tools"]) <= set(report["tools"])
    # delivery: required on producers, absent on gates.
    assert ("delivery" in report) == (not entry["gate"])


@pytest.mark.parametrize("name", sorted(EXAMPLES))
def test_report_paths_are_relative_to_their_named_argument(name, contract):
    report = _example(name)
    entry = contract.entries[report["operation"]]
    kinds = {i["name"]: i["kind"] for i in entry["inputs"]}
    for item in report["inputs"]:
        assert item["name"] in kinds, item
        # A file argument is the file itself; a directory argument lists files under it.
        assert (item["path"] == ".") == (kinds[item["name"]] == "file"), item
    writes = any("{out_dir}" in a for a in entry["command"])
    for item in report["outputs"]:
        assert writes and item["name"] == "out_dir" and item["path"] != ".", item
    for item in report.get("directory_digests", []):
        assert item["path"] == ".", item
        assert kinds.get(item["name"]) == "directory" or (writes and item["name"] == "out_dir"), item


@pytest.mark.parametrize("inside_out_dir", [False, True], ids=["external-report", "nested-report"])
def test_golden_directory_digest_matches_fixture(contract, tmp_path, inside_out_dir):
    from mrmaliang.digests import directory_files
    from mrmaliang.gate_report import Report

    expected = _example("directory-digest.json")
    out_dir = tmp_path / "out_dir"
    shutil.copytree(CONTRACT / "examples" / "fixtures" / "directory-digest" / "out_dir", out_dir)
    target = (out_dir if inside_out_dir else tmp_path) / "report.json"
    target.write_text("{}\n", encoding="utf-8")

    report = Report(contract.entries[expected["operation"]], expected["schema_version"], tools=expected["tools"])
    # The report path is excluded from the out_dir digest (the contract's directory digest rule).
    out_files = directory_files(out_dir, exclude=target)
    fd = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        report.write(fd, target.name, out_files=out_files)
    finally:
        os.close(fd)

    actual = _load(target)
    contract.report_schema.validate(actual)
    assert actual["outputs"] == expected["outputs"]
    assert actual["directory_digests"] == expected["directory_digests"]


def test_directory_digest_frames_the_utf8_path_bytes():
    from mrmaliang.digests import directory_sha256

    nested = bytes.fromhex("12" * 32)
    root = bytes.fromhex("34" * 32)
    expected = hashlib.sha256(b"\0\0\0\0\0\0\0\x05a.txt" + root
                              + b"\0\0\0\0\0\0\0\x09\xc3\xa9/\xce\xb2.txt" + nested).hexdigest()
    assert directory_sha256({"é/β.txt": nested.hex(), "a.txt": root.hex()}) == expected


def test_examples_cover_a_producer_partial():
    partial = _example("producer-partial.json")
    assert partial["operation"] in PRODUCERS and partial["delivery"] == "partial"


@pytest.mark.parametrize(
    "path",
    ["/abs/manuscript.md", "../outside.txt", "sources/../../x", "./a", "a\\b", "a//b", "sources/"],
)
def test_schema_rejects_paths_that_escape_their_argument(path, contract):
    report = _example("pass.json")
    report["inputs"][2]["path"] = path
    assert not contract.report_schema.is_valid(report)


def test_a_minor_report_with_an_extra_field_passes_the_1_0_schema(contract):
    report = _load(FIXTURES / "report-1.1-extra-field.json")
    assert report["schema_version"] == "1.1"
    assert set(report) - set(contract.report_schema.schema["properties"]), "fixture needs an unknown field"
    assert contract.report_schema.is_valid(report)
    assert contract.disposition(0, json.dumps(report)) == "pass"


def test_unknown_fields_are_ignored_in_nested_objects(contract):
    report = _example("fail.json")
    report["inputs"][0]["size"] = 123
    report["findings"][0]["hint"] = "add a page locator"
    report["outputs"].append({"name": "out_dir", "path": "x.json", "sha256": "0" * 64, "media_type": "application/json"})
    assert contract.report_schema.is_valid(report)


def _mutate(name, **changes):
    report = copy.deepcopy(_example(name))
    for key, value in changes.items():
        if value is None:
            report.pop(key)
        else:
            report[key] = value
    return report


@pytest.mark.parametrize(
    "report",
    [
        pytest.param(_mutate("pass.json", status="ok"), id="unknown-status"),
        pytest.param(_mutate("pass.json", check_ids=None), id="missing-check-ids"),
        pytest.param(_mutate("pass.json", inputs=[{"name": "bundle", "path": "a", "sha256": "abc"}]), id="short-digest"),
        pytest.param(_mutate("pass.json", inputs=[{"path": ".", "sha256": "0" * 64}]), id="input-without-name"),
        pytest.param(_mutate("pass.json", schema_version="2.0"), id="unknown-major"),
        pytest.param(_mutate("pass.json", operation="validate-claims"), id="undotted-operation"),
        pytest.param(_mutate("pass.json", tools={"pandoc": 3}), id="tool-version-not-string"),
        pytest.param(_mutate("pass.json", delivery="complete"), id="gate-with-delivery"),
        pytest.param(_mutate("producer-partial.json", delivery=None), id="producer-without-delivery"),
        pytest.param(_mutate("producer-partial.json", delivery="mostly"), id="bad-delivery"),
        pytest.param(_mutate("fail.json", status="pass"), id="pass-with-error-finding"),
        pytest.param(_mutate("blocked.json", findings=[]), id="blocked-without-reason"),
    ],
)
def test_schema_rejects_bad_reports(report, contract):
    assert not contract.report_schema.is_valid(report)


def test_failed_producer_cannot_claim_complete_delivery(contract):
    report = _mutate("producer-partial.json", status="blocked", delivery="complete")
    report["findings"].append({"id": "env.pandoc", "severity": "error", "claim_ref": None,
                               "source_ref": None, "message": "Pandoc not found."})
    assert not contract.report_schema.is_valid(report)
    report["delivery"] = "partial"
    assert contract.report_schema.is_valid(report)


def test_null_tool_version_is_a_probe_result_not_a_status(contract):
    # A pass may record a tool the probe did not find; only status decides blocked.
    report = _example("pass.json")
    report["tools"]["pandoc"] = None
    assert contract.report_schema.is_valid(report)
    assert contract.disposition(0, json.dumps(report)) == "pass"


# --- exit code <-> status ---------------------------------------------------

def test_every_status_has_exactly_one_exit_code(contract):
    statuses = contract.report_schema.schema["properties"]["status"]["enum"]
    assert sorted(contract.exit_codes.values()) == sorted(statuses)
    assert len(set(contract.exit_codes.values())) == len(contract.exit_codes)


@pytest.mark.parametrize("code,status", sorted(EXIT_TO_STATUS.items()))
def test_status_maps_to_its_exit_code(code, status, contract):
    report = _example("pass.json") if status == "pass" else _mutate("fail.json", status=status)
    assert contract.disposition(code, json.dumps(report)) == status
    for other in EXIT_TO_STATUS:
        if other != code:
            assert contract.disposition(other, json.dumps(report)) == "error"


@pytest.mark.parametrize(
    "code,text",
    [
        pytest.param(None, json.dumps(_example("pass.json")), id="timeout-with-valid-report"),
        pytest.param(0, None, id="missing-report"),
        pytest.param(0, "{not json", id="malformed-json"),
        pytest.param(0, json.dumps({"status": "pass"}), id="report-fails-schema"),
        pytest.param(0, json.dumps(_mutate("pass.json", schema_version="2.0")), id="unknown-major"),
        pytest.param(5, json.dumps(_example("pass.json")), id="unknown-code"),
        pytest.param(-9, None, id="killed"),
    ],
)
def test_anything_else_is_error(code, text, contract):
    assert contract.disposition(code, text) == "error"
