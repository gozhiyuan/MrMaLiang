# Validator contract

MrMaLiang owns this contract. MalaClaw, Orca skills and any other caller run MrMaLiang verbs and read their reports; they reference validators by name only and pin a MrMaLiang revision.

| File | What it is |
|---|---|
| `validators.json` | The manifest: every planned `mrmaliang <verb>`, its argv, inputs, timeout, network use and whether it is a gate. |
| `schemas/validators-manifest.schema.json` | Schema for `validators.json`. |
| `schemas/validator-report.schema.json` | Schema for the one JSON report every verb writes, on success and on failure. |
| `schemas/examples/*.json` | Example reports (pass, fail, blocked, producer partial). |
| `tests/test_validator_contract.py` | The contract test; consumers can run it against their pinned revision. |

Every entry is `implemented: false` until the `mrmaliang` CLI ships that verb (phase 2). A consumer must not call an unimplemented entry.

## Commands

`command` is an argv list. Placeholders are `{<input name>}` for each declared input, `{out_dir}` for producers that write files, and `{report}` for the report path, which every verb takes. The caller supplies every path; verbs read nothing else and write only under `{out_dir}` and to `{report}`.

## Exit code and status

The exit code and the report's `status` match one to one, so the report alone is enough:

| Exit | `status` | Meaning | Consumer disposition |
|---|---|---|---|
| 0 | `pass` | Every check ran and passed. | accept |
| 1 | `fail` | A gate failed, including missing evidence. | reject |
| 2 | `invalid` | Input or schema problem. | reject |
| 3 | `blocked` | A required check or tool was unavailable. An environment problem, not a verdict on the manuscript. | blocked |
| 4 | `error` | Operational failure. | error |

Anything else is `error`: a missing or malformed report, a report that does not validate, a report whose `status` disagrees with the exit code, a timeout (`timeout_seconds` in the manifest), a signal, or any other exit code. No nonzero code is ever a pass. A `pass` carries no `error` finding; every other status carries at least one `error` finding saying why.

## Gates and producers

Only entries with `gate: true` (`validate-bundle`, `validate-manuscript`, `validate-claims`, `validate-assets`, `validate-readiness`) may be used as deliverable gates. Producers (`prepare-sources`, `render`, `package`, `doctor`) have `gate: false`; their success is never a validation pass. A producer may report `status: pass` with `delivery: partial` when it wrote only some planned outputs; gate reports never carry `delivery`.

## Determinism

The same input digests, the same tool versions (`tools`) and the same `schema_version` give the same `status` and `findings`. Validators make no model calls. No validator uses the network unless its manifest entry says `network: true`; every planned entry is `false`. Inputs and outputs are listed with their SHA-256 so a result can be tied to exact bytes, and `check_ids` lists every check that ran so a pass says what it covered.

## Versioning

`validators.json` and each report carry `schema_version` as `MAJOR.MINOR`, starting at `1.0`.

- Minor bump: adding an optional field, a new manifest entry, a new check id or a new finding id. A consumer that only reads the fields it knows needs no code change when it moves its pin.
- Major bump: removing or renaming a field, making a field required, changing a type, changing an enum (including `status`), or changing the exit-code table.
- Flipping an entry to `implemented: true`, or changing its `timeout_seconds`, is a manifest change, not a schema change; consumers pick it up when they move their pin.
- Schemas are strict (`additionalProperties: false`). A report is validated against the schema at the same MrMaLiang revision that wrote it. A consumer rejects a major version it does not know.
