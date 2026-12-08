"""Contract tests for validators.json and the validator report schema.

Offline and model-free: they read only files in this repo. MalaClaw pins a
MrMaLiang revision and runs the same checks against it.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

import pytest

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ROOT / "schemas"
EXAMPLES = SCHEMAS / "examples"

EXIT_TO_STATUS = {0: "pass", 1: "fail", 2: "invalid", 3: "blocked", 4: "error"}
GATES = {"validate-bundle", "validate-manuscript", "validate-claims", "validate-assets", "validate-readiness"}
PRODUCERS = {"prepare-sources", "render", "package", "doctor"}
PLACEHOLDER = re.compile(r"\{([a-z_]+)\}")


def _load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _validator(name: str) -> Draft202012Validator:
    schema = _load(SCHEMAS / name)
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema, format_checker=Draft202012Validator.FORMAT_CHECKER)


@pytest.fixture(scope="module")
def manifest():
    return _load(ROOT / "validators.json")


@pytest.fixture(scope="module")
def report_validator():
    return _validator("validator-report.schema.json")


def disposition(exit_code: int | None, report_text: str | None, report_validator) -> str:
    """Reference reading of the contract: what a consumer records for one run.

    exit_code is None on a timeout. A missing or malformed report, a report
    that disagrees with the exit code, or any unknown code is "error".
    """
    if exit_code is None or exit_code not in EXIT_TO_STATUS or report_text is None:
        return "error"
    try:
        report = json.loads(report_text)
    except ValueError:
        return "error"
    if not report_validator.is_valid(report):
        return "error"
    if report["status"] != EXIT_TO_STATUS[exit_code]:
        return "error"
    return report["status"]


# --- manifest ---------------------------------------------------------------

def test_manifest_matches_its_schema(manifest):
    errors = list(_validator("validators-manifest.schema.json").iter_errors(manifest))
    assert not errors, [e.message for e in errors]


def test_manifest_lists_planned_gates_and_producers(manifest):
    entries = {v["name"]: v for v in manifest["validators"]}
    assert len(entries) == len(manifest["validators"]), "duplicate validator names"
    assert set(entries) == GATES | PRODUCERS
    assert {n for n, v in entries.items() if v["gate"]} == GATES
    assert all(v["implemented"] is False for v in entries.values())
    assert all(v["network"] is False for v in entries.values())


def test_manifest_commands_use_declared_placeholders(manifest):
    for v in manifest["validators"]:
        argv = v["command"]
        assert argv[:2] == ["mrmaliang", v["name"]]
        used = {m for arg in argv for m in PLACEHOLDER.findall(arg)}
        declared = {i["name"] for i in v["inputs"]}
        assert "report" in used, v["name"]
        assert used - {"report", "out_dir"} == declared, v["name"]
        # Gates only read; producers that write files take an output directory.
        if v["gate"]:
            assert "out_dir" not in used, v["name"]


def test_manifest_points_at_the_report_schema(manifest):
    for v in manifest["validators"]:
        assert (ROOT / v["report_schema"]).is_file()


def test_manifest_schema_rejects_a_bad_exit_code_map(manifest):
    bad = copy.deepcopy(manifest)
    bad["validators"][0]["exit_codes"]["1"] = "pass"
    assert not _validator("validators-manifest.schema.json").is_valid(bad)


# --- reports ----------------------------------------------------------------

EXAMPLE_FILES = ["pass.json", "fail.json", "blocked.json", "producer-partial.json"]


@pytest.mark.parametrize("name", EXAMPLE_FILES)
def test_example_reports_match_schema(name, report_validator, manifest):
    report = _load(EXAMPLES / name)
    errors = list(report_validator.iter_errors(report))
    assert not errors, [e.message for e in errors]
    entries = {v["name"]: v for v in manifest["validators"]}
    assert report["operation"] in entries
    # Every finding names a check that ran.
    assert {f["id"] for f in report["findings"]} <= set(report["check_ids"])
    # delivery belongs to producers only.
    if entries[report["operation"]]["gate"]:
        assert "delivery" not in report


def test_examples_cover_the_named_cases():
    statuses = {n: _load(EXAMPLES / n)["status"] for n in EXAMPLE_FILES}
    assert statuses == {
        "pass.json": "pass",
        "fail.json": "fail",
        "blocked.json": "blocked",
        "producer-partial.json": "pass",
    }
    partial = _load(EXAMPLES / "producer-partial.json")
    assert partial["operation"] in PRODUCERS and partial["delivery"] == "partial"


_DROP = object()


def _mutate(name, **changes):
    report = copy.deepcopy(_load(EXAMPLES / name))
    for key, value in changes.items():
        if value is _DROP:
            report.pop(key)
        else:
            report[key] = value
    return report


@pytest.mark.parametrize(
    "report",
    [
        pytest.param(_mutate("pass.json", status="ok"), id="unknown-status"),
        pytest.param(_mutate("pass.json", check_ids=_DROP), id="missing-check-ids"),
        pytest.param(_mutate("pass.json", tools={"pandoc": None}), id="tools-missing-pinned"),
        pytest.param(_mutate("pass.json", inputs=[{"path": "a", "sha256": "abc"}]), id="short-digest"),
        pytest.param(_mutate("pass.json", schema_version="2.0"), id="unknown-major"),
        pytest.param(_mutate("pass.json", extra=1), id="unknown-field"),
        pytest.param(_mutate("pass.json", delivery="mostly"), id="bad-delivery"),
        pytest.param(_mutate("fail.json", status="pass"), id="pass-with-error-finding"),
        pytest.param(_mutate("blocked.json", findings=[]), id="blocked-without-reason"),
    ],
)
def test_schema_rejects_bad_reports(report, report_validator):
    assert not report_validator.is_valid(report)


# --- exit code <-> status ---------------------------------------------------

def test_every_status_has_exactly_one_exit_code(report_validator, manifest):
    statuses = report_validator.schema["properties"]["status"]["enum"]
    assert sorted(EXIT_TO_STATUS.values()) == sorted(statuses)
    for v in manifest["validators"]:
        assert {int(k): s for k, s in v["exit_codes"].items()} == EXIT_TO_STATUS


@pytest.mark.parametrize("code,status", sorted(EXIT_TO_STATUS.items()))
def test_status_maps_to_its_exit_code(code, status, report_validator):
    report = _load(EXAMPLES / "pass.json") if status == "pass" else _mutate("fail.json", status=status)
    assert disposition(code, json.dumps(report), report_validator) == status
    for other in EXIT_TO_STATUS:
        if other != code:
            assert disposition(other, json.dumps(report), report_validator) == "error"


@pytest.mark.parametrize(
    "code,text",
    [
        pytest.param(None, (EXAMPLES / "pass.json").read_text(encoding="utf-8"), id="timeout-with-valid-report"),
        pytest.param(0, None, id="missing-report"),
        pytest.param(0, "{not json", id="malformed-json"),
        pytest.param(0, json.dumps({"status": "pass"}), id="report-fails-schema"),
        pytest.param(5, None, id="unknown-code"),
        pytest.param(-9, None, id="killed"),
    ],
)
def test_anything_else_is_error(code, text, report_validator):
    assert disposition(code, text, report_validator) == "error"
