---
name: research-package
description: Use when a research manuscript needs a rendered preview (HTML, and PDF when an engine is available) or when someone asks for a delivery package. Runs the mrmaliang render producer and reports partial output as partial. Packaging itself is declared but not implemented in the CLI, so this skill stops there and says so.
---

# Research package: render a preview; packaging is not available yet

You produce a rendered preview of the manuscript for people to read. Rendering is a producer: its
success is never a validation pass and never makes a manuscript ready. Readiness comes only from
research-readiness.

## Verbs

| Verb | Command | Kind | Implemented |
|---|---|---|---|
| `mrmaliang.render` | `mrmaliang render --manuscript <file> --assets <dir> --out <dir> --report <file>` | producer | yes |
| `mrmaliang.package` | (not run: declared in the contract but not implemented) | producer | no |

Pass **absolute paths**.

## Packaging is not implemented

`mrmaliang.package` is declared in the validator manifest with `"implemented": false`. A caller must not
plan or run an unimplemented entry; if run, it only reports `invalid` (exit 2) saying it is not
implemented. **Do not run it, and do not work around it** by zipping files, copying the project, or writing
your own manifest of digests. Tell the person who asked that packaging is not available in this version of
MrMaLiang, and offer the rendered preview below instead. Before you say this, read the `implemented` flag of
`mrmaliang.package` in the installed `validators.json`; if a later version marks it implemented, this skill
is out of date: say so and stop.

## Procedure: render a preview

1. Create a new run directory `<run>` (see Reading a report). The output directory `<run>/render` must not
   exist yet; it is outside the project and not inside the manuscript or the assets directory.
2. Render:

   ```bash
   mrmaliang render --manuscript <project>/manuscript.md --assets <project>/assets --out <run>/render --report <run>/render.json
   ```

3. Read `status` and `delivery` from the report:
   - `pass` with `delivery: complete`: `manuscript.html`, `manuscript.pdf` and the rendered figures are in
     the output directory.
   - `pass` with `delivery: partial`: some planned output is missing. Report it as **partial**, never as
     complete, and list each `warning` finding that makes it partial: no PDF engine (`render.pdf`, HTML
     only), a missing or unavailable figure or table (`render.assets`), a figure that failed to render
     (`render.figures`), or content removed by the content policy (`render.content`).
   - With either delivery, report the other warnings, such as `render.cross-references` (for example
     `unreferenced: sec:intro`), as advisory. They do not by themselves make delivery partial.
   - Citations stay as their keys and data figures and tables are captioned `[unaudited data]`, because
     render takes no source bundle. Say so when you share the preview.

## Reading a report

Give every run a fresh report path that does not exist yet: create a new run directory `<run>` under
`<runs>/` for each CLI run (for example `<runs>/0007/`) and never reuse one. **Never delete, move or overwrite
anything at a report path before a run**: the CLI checks the path against its inputs and outputs and refuses
a collision itself (exit 2, nothing written). Accept a result only when all of these hold; otherwise treat the
run as **error**:

- the process exited on its own within the verb's `timeout_seconds` in `validators.json` (a timeout or a
  signal is an error) with an exit code from 0 to 4;
- the report exists at the path you passed, parses as JSON, and validates against
  `schemas/validator-report.schema.json` (the path is relative to `validators.json`);
- its `operation` is the verb you ran (for example `mrmaliang.validate-bundle`), and its `status` matches the
  exit code: 0 `pass`, 1 `fail`, 2 `invalid`, 3 `blocked`, 4 `error`.

`validators.json` and `schemas/` ship inside the installed package, in `mrmaliang/contract/` (in a source
checkout: `src/mrmaliang/contract/validators.json`). Find the directory with the Python that runs the CLI:
`python -c 'import importlib.resources as r; print(r.files("mrmaliang") / "contract")'`. Read both files as data.

A missing or malformed report is an error, never a pass. When no report was written (the CLI refuses a
report path that is, or lies inside, an input or `--out`, and then writes nothing), read the reason on stderr.

Then read `delivery` and the findings. A non-pass run publishes nothing, with one exception: if the report
could not be written after `--out` was published, the run is exit 4 and the output stays. Never use an
`--out` from a run that did not end in a valid `pass` report.

## What to do on each exit code

- **0 pass**: share the output directory, stating `delivery` (complete or partial) as above.
- **1 fail**: Pandoc ran but did not write the HTML. Report the `error` findings; it says nothing about the
  manuscript's validity.
- **2 invalid**: an argument problem, such as an `--out` that exists and is not empty, or that sits inside an
  input. Choose a new `--out` and rerun.
- **3 blocked**: Pandoc or matplotlib is missing, or a PDF engine is present but unusable (the message names
  the path), or the Tectonic cache is missing. Not a verdict on the manuscript: report the `error` finding
  and stop.
- **4 error**: an operational failure, including another run publishing to the same `--out` first, or a
  report-write failure after publishing. Do not use that `--out` directory, even if it holds files. Report the `error` findings
  and stop; any new attempt by the runner uses a new run directory and so a new `--out`.
