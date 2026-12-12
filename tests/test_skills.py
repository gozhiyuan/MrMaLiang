"""The research skills in skills/ name only verbs the validator manifest declares, with matching flags.

Read as data, like a caller that loads the skills: no model, no CLI run.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SKILLS = ROOT / "skills"
MANIFEST = json.loads((ROOT / "src" / "mrmaliang" / "contract" / "validators.json").read_text(encoding="utf-8"))
ENTRIES = {entry["name"]: entry for entry in MANIFEST["validators"]}
RUBRIC = json.loads((ROOT / "src" / "mrmaliang" / "skills" / "rubric.json").read_text(encoding="utf-8"))
NAMES = ["research-evidence", "research-draft", "research-review", "research-revise", "research-readiness",
         "research-package"]
ROW = re.compile(r"^\| `(mrmaliang\.[a-z][a-z0-9-]*)` \| (.+?) \| (gate|producer) \| (yes|no) \|$", re.M)
FENCE = re.compile(r"```[a-z]*\n(.*?)```", re.S)
COMMAND = re.compile(r"\bmrmaliang ([a-z][a-z0-9-]*)((?: --[a-z-]+ \S+)*)")
DOTTED = re.compile(r"\bmrmaliang\.([a-z][a-z0-9-]*)")


def _flags(command: list[str] | str) -> list[str]:
    tokens = command.split() if isinstance(command, str) else command
    return [token for token in tokens if token.startswith("--")]


def _skill(name: str) -> tuple[dict[str, str], str]:
    text = (SKILLS / name / "SKILL.md").read_text(encoding="utf-8")
    assert text.startswith("---\n"), name
    head, body = text[4:].split("\n---\n", 1)
    meta = dict(line.split(": ", 1) for line in head.splitlines())
    return meta, body


def _table(body: str) -> dict[str, tuple[str, str, bool]]:
    rows = {name: (command, kind, implemented == "yes") for name, command, kind, implemented in ROW.findall(body)}
    assert rows, "a ## Verbs table with at least one row"
    return rows


def test_the_six_skills_and_nothing_else():
    assert sorted(p.name for p in SKILLS.iterdir() if p.is_dir()) == sorted(NAMES)


@pytest.mark.parametrize("name", NAMES)
def test_frontmatter_names_the_skill_and_says_when_to_use_it(name):
    meta, _ = _skill(name)
    assert set(meta) == {"name", "description"}
    assert meta["name"] == name
    assert meta["description"].startswith("Use ") and len(meta["description"]) <= 1024


@pytest.mark.parametrize("name", NAMES)
def test_verbs_table_matches_the_manifest(name):
    _, body = _skill(name)
    for verb, (command, kind, implemented) in _table(body).items():
        entry = ENTRIES.get(verb)
        assert entry is not None, f"{name}: {verb} is not in validators.json"
        assert kind == ("gate" if entry["gate"] else "producer"), (name, verb)
        assert implemented is entry["implemented"], f"{name}: {verb} implemented flag differs from validators.json"
        if implemented:
            assert command == "`" + " ".join(
                a if not a.startswith("{") else f"<{'file' if a == '{report}' else _kind(entry, a)}>"
                for a in entry["command"]) + "`", (name, verb, command)


def _kind(entry: dict, placeholder: str) -> str:
    name = placeholder[1:-1]
    if name == "out_dir":
        return "dir"
    kind = next(item["kind"] for item in entry["inputs"] if item["name"] == name)
    return "dir" if kind == "directory" else "file"


@pytest.mark.parametrize("name", NAMES)
def test_commands_run_only_implemented_verbs_from_the_table_with_manifest_flags(name):
    _, body = _skill(name)
    table = _table(body)
    commands = [m for block in FENCE.findall(body) for m in COMMAND.finditer(block)]
    run = {f"mrmaliang.{m.group(1)}" for m in commands}
    for match in commands:
        verb = f"mrmaliang.{match.group(1)}"
        assert verb in table, f"{name}: runs {verb}, which its Verbs table does not list"
        assert table[verb][2] and ENTRIES[verb]["implemented"], f"{name}: runs unimplemented {verb}"
        assert _flags(match.group(2)) == _flags(ENTRIES[verb]["command"]), (name, match.group(0))
    implemented = {verb for verb, row in table.items() if row[2]}
    assert implemented <= run, f"{name}: lists {implemented - run} without showing how to run it"
    for dotted in DOTTED.findall(body):
        assert f"mrmaliang.{dotted}" in ENTRIES, f"{name}: names unknown mrmaliang.{dotted}"


@pytest.mark.parametrize("name", NAMES)
def test_every_exit_code_has_a_disposition(name):
    _, body = _skill(name)
    for code, status in MANIFEST["exit_codes"].items():
        assert f"- **{code} {status}**" in body, (name, code)
    assert "not a verdict" in body.lower(), name


@pytest.mark.parametrize("name", NAMES)
def test_skills_stand_alone_from_the_native_job_core(name):
    text = (SKILLS / name / "SKILL.md").read_text(encoding="utf-8")
    assert "malaclaw" not in text.lower(), name
    assert not re.search(r"\bmaliang\b", text), name
    assert "mrmaliang.validate:" not in text, name


def test_every_implemented_verb_is_covered_by_a_skill():
    listed = set()
    for name in NAMES:
        listed |= set(_table(_skill(name)[1]))
    assert {n for n, e in ENTRIES.items() if e["implemented"]} <= listed


def test_package_skill_states_package_is_not_implemented_and_stops():
    _, body = _skill("research-package")
    assert _table(body)["mrmaliang.package"][2] is False
    assert ENTRIES["mrmaliang.package"]["implemented"] is False
    assert "not implemented" in body and "do not work around it" in body.lower()


def test_review_skill_carries_the_rubric():
    _, body = _skill("research-review")
    assert f'"rubric_id": "{RUBRIC["id"]}"' in body
    for dimension in RUBRIC["dimensions"]:
        assert f"- `{dimension}`: {RUBRIC['descriptors'][dimension]}" in body, dimension


def test_review_skill_writes_only_obligations_the_gate_emits():
    _, body = _skill("research-review")
    obligations = body[body.index("## Obligations"):body.index("## Ledger rows")]
    assert not re.search(r"^- `asset:", obligations, re.M), "asset obligations are not ledger rows here"
    assert "only** for obligations this gate emits" in obligations and "advisory `review/report.md`" in obligations


def test_readiness_skill_forbids_agents_from_writing_trust_files():
    _, body = _skill("research-readiness")
    assert "Never create, edit, copy or delete the trust files" in body
    assert "attestations.jsonl" in body and "resolutions.json" in body
    assert "verifies no signature" in body and "protected copy of the project" in body
    assert '{"kind": "source"' not in body, "the skill must not hand agents the record format"


@pytest.mark.parametrize("name", NAMES)
def test_skills_treat_untrusted_reports_as_errors(name):
    _, body = _skill(name)
    assert "validator-report.schema.json" in body and "`operation`" in body and "timeout_seconds" in body
    assert "A missing or malformed report is an error, never a pass." in body


@pytest.mark.parametrize("name", NAMES)
def test_reports_go_to_a_fresh_run_directory_and_nothing_is_deleted_first(name):
    _, body = _skill(name)
    assert "Never delete, move or overwrite" in body and "delete any old file" not in body
    for block in FENCE.findall(body):
        for match in COMMAND.finditer(block):
            report = match.group(2).split("--report ")[1].split()[0]
            # Only research-readiness writes canonical reports, by rerunning the gate (the CLI does the write).
            canonical = name == "research-readiness" and report == f"<project>/reports/{match.group(1)}.json"
            assert report.startswith("<run>/") or canonical, (name, match.group(0))


def test_readiness_promotes_by_rerunning_the_gate_never_by_copying():
    _, body = _skill("research-readiness")
    assert "Never copy, move or link a report" in body and "Do not fall back to copying" in body
    canonical = [m.group(1) for block in FENCE.findall(body) for m in COMMAND.finditer(block)
                 if "--report <project>/reports/" in m.group(0)]
    assert sorted(canonical) == ["validate-assets", "validate-bundle", "validate-claims", "validate-manuscript"]
