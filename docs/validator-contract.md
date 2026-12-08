# Validator contract

MrMaLiang owns this contract. MalaClaw, Orca skills and any other caller run MrMaLiang verbs and read their reports. They reference validators by name only.

## Where it lives

The contract is pure data in `src/mrmaliang/contract/`, shipped in the wheel as package data:

| File | What it is |
|---|---|
| `validators.json` | The manifest: every planned verb, its argv, inputs, required tools, timeout, network use and whether it is a gate. |
| `schemas/validators-manifest.schema.json` | Schema for `validators.json`. |
| `schemas/validator-report.schema.json` | Schema for the one JSON report every verb writes, on success and on failure. |
| `examples/*.json` | Example reports: pass, fail, blocked, producer partial. |

`tests/test_validator_contract.py` is the contract test. `mrmaliang.contract.manifest_path()` (also `report_schema_path()` and `manifest_schema_path()`) finds the files through `importlib.resources`, but that is only a convenience for Python callers. **A consumer never needs to import mrmaliang.** The directory works wherever it is: in an installed package, a checkout or a vendored copy. Every link between the files is relative. The manifest's `$schema` and each entry's `report_schema` are paths **relative to the manifest file**. Schemas have no `$id`, and every `$ref` is internal (`#/...`).

**Pinning.** Pin a MrMaLiang commit together with the sha256 of each contract file. Do not resolve anything by URL, since no URL is versioned.

## Names and commands

Names are dotted, `mrmaliang.<verb>` (pattern `^mrmaliang\.[a-z][a-z0-9-]*$`). They are stable within a major version; a rename is a major bump.

`command` is an argv template. `command[0]` is the executable and `command[1]` is the verb. A caller replaces each placeholder with a path: `{<input name>}` for each declared input, `{out_dir}` for producers that write files, and `{report}` for the report, which every verb takes. Callers pass **absolute paths**. A `directory` input is read **recursively**. Verbs read only their inputs and write only under `{out_dir}` and to `{report}`.

Every entry is `implemented: false` until the CLI ships that verb, and **consumers must not plan or run an unimplemented entry**. Before an entry is set to `implemented: true`, `command[0]` must be a `[project.scripts]` entry in `pyproject.toml` (the test enforces this). The planned executable `mrmaliang` is added in the CLI phase; today only `maliang` is installed.

## Exit code and status

The manifest has one top-level `exit_codes` table. The exit code and the report's `status` match one to one, so the report alone is enough:

| Exit | `status` | Meaning | Consumer disposition |
|---|---|---|---|
| 0 | `pass` | Every check ran and passed. | accept |
| 1 | `fail` | A gate failed, including missing evidence. | reject |
| 2 | `invalid` | Input or schema problem. | reject |
| 3 | `blocked` | A required check or tool was unavailable. An environment problem, not a verdict on the manuscript. | blocked |
| 4 | `error` | Operational failure. | error |

**Anything outside `exit_codes` is `error`.** That covers an unknown exit code or status, a status that disagrees with the exit code, a missing or malformed report, a report that does not validate, a timeout (`timeout_seconds`) and a signal. No nonzero code is ever a pass. A `pass` carries no `error` finding; every other status carries at least one `error` finding saying why.

The CLI phase needs a structured "blocked" outcome from the core, so that exit 3 never depends on matching message text. Today a missing Pandoc is recorded as a failed check; PR #13 adds the structured outcome.

## Gates and producers

Only entries with `gate: true` (`mrmaliang.validate-bundle`, `-manuscript`, `-claims`, `-assets`, `-readiness`) may be used as deliverable gates. Producers (`mrmaliang.prepare-sources`, `.render`, `.package`, `.doctor`) have `gate: false`, and their success is never a validation pass.

`delivery` is **required on producer reports and absent on gate reports**. The report schema enforces this only for the operations known at that schema version (it lists them by name), so a producer or gate added in a later minor version is not covered by an older schema; the contract test enforces the rule for every manifest entry.

| Producer report | Meaning |
|---|---|
| `pass` + `complete` | Every planned output was written; the job is complete. |
| `pass` + `partial` | The listed outputs are published as partial; the job is not complete. |
| `fail`, `invalid`, `blocked`, `error` (always `partial`) | The artifact was not produced. This is not a validation verdict. |

## Reports

- **Paths.** Each `inputs[]` and `outputs[]` item has a `name`: the manifest input name, or `out_dir` for outputs. Its `path` is **relative to the path passed for that argument**, with `/` separators. It is `.` when the argument is the file itself. It is never absolute and never contains `.` or `..` segments. Directory inputs are listed file by file.
- **Tools.** `tools` is an open map from each tool the run used or probed to its version. Each manifest entry declares its `required_tools`, and the report lists at least those. A `null` version means the probe found nothing. It does not by itself mean blocked; only `status` says that.
- **Coverage.** `check_ids` lists every check that ran, and every finding's `id` appears in it.

## Determinism

The same input digests, the same tool versions and the same `schema_version` give the same `status` and `findings`. Validators make no model calls. No validator uses the network unless its entry says `network: true`; every planned entry is `false`.

## Versioning

`validators.json` and each report carry `schema_version` as `MAJOR.MINOR`, starting at `1.0`.

- **Consumers ignore unknown fields within a known major version, and reject an unknown major version.** Objects are open to unknown properties at the top level of the manifest, its entries and inputs, and the report with its findings, inputs and outputs. So a 1.1 report validates against the 1.0 schema (the test checks this).
- A minor bump may only add: an optional field, a manifest entry, a check id or a finding id.
- A major bump is needed to remove or rename a field or a validator name, make a field required, change a type, change an enum (including `status`), or change `exit_codes`.
- Setting `implemented: true` on an entry, or changing its `timeout_seconds` or `required_tools`, is a manifest change. Consumers pick it up when they move their pin.

## Consumer notes: deltas from MalaClaw PR #9

MalaClaw PR #9 was written against an earlier draft. To consume this contract, it needs these changes:

1. **Dotted names** `mrmaliang.<verb>` (for example `mrmaliang.validate-manuscript`) replace the provisional `mrmaliang.sources.check`, `mrmaliang.citations.validate`, `mrmaliang.manuscript.render` and `mrmaliang.readiness.validate`.
2. **Structured `inputs`** (`[{name, kind}]`) replace `input_paths`. MalaClaw maps its artifact ids to input names.
3. **Placeholder substitution in `command`** (`{name}`, `{out_dir}`, `{report}`) replaces a fixed `--json --out <report>` convention.
4. **Honour `implemented: false`**: refuse to plan or run such an entry, and say so in `plan`.
5. Read `exit_codes` from the top level of the pinned manifest instead of defining it in MalaClaw. Read the contract as data from a directory, and never import mrmaliang to do so.
