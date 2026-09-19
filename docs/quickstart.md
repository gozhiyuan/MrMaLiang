# MrMaLiang Quick Start

MrMaLiang requires Node.js 22+ and a compatible `malaclaw` command on `PATH`. MalaClaw remains an external runtime dependency.

```bash
npm install
npm run build
npm link --workspace @mr-maliang/maliang
maliang template list
```

The source checkout and published installations both use the same public
`maliang` command. Component CLIs are private workflow implementation details.

For a survey:

```bash
maliang init agent-survey --template paper.survey --topic "Long-horizon agent memory"
maliang run agent-survey --runtime codex
```

## The paper brief

A paper workspace is driven by `project-brief.yaml`. That file is yours:
`maliang sync` never rewrites it. `longwrite.yaml`, `malaclaw.yaml` and
`project_brief.md` are generated from it and carry a provenance header, so a
hand edit to one of them is reported as a conflict rather than silently
discarded.

Only `topic` is required. Effort presets (`quick`, `standard`, `thorough`,
`exhaustive`) resolve deterministically into explicit limits, and a preset can
only ever *lower* a ceiling you set in `budget:` — choosing a bigger preset
never authorizes more spending than you allowed.

Two commands read the brief and spend nothing:

```bash
maliang plan  agent-survey   # what will be produced, in plain language
maliang check agent-survey   # configuration, workflow topology, local prerequisites
```

Neither contacts a provider. A successful `check` means the project is
runnable; it is not permission to run it.

`check` also compares the generated files on disk against what the brief
compiles to today, because `run` executes `malaclaw.yaml` rather than the
brief. A manifest that is missing, hand-edited, or simply older than the brief
is reported, and `run` refuses to start until `maliang sync` reconciles it —
otherwise editing `budget:` and running without syncing would launch the
previous, higher budget while you believed the edit was in force. Nothing is
regenerated for you: an edit you meant to keep is never overwritten to make a
run start.

`check` answers a second question too: whether this is a runnable *real paper*.
A `--research-provider seed` workspace is an offline rehearsal of the control
plane, so `check` reports it as ineligible — and that is not a synchronization
problem, so it does not block the dry-run rehearsal that `init` suggests. Only
the generation and budget findings stop `run`.

If you would rather describe the paper in conversation than edit YAML, the
`paper-brief` skill interviews you and writes the brief — then hands off to
these same deterministic commands.

Add a repository and its original paper without enabling experiment execution:

```bash
maliang init repo-survey \
  --template paper.survey \
  --topic "Architecture and evidence of an autonomous research system" \
  --repository https://github.com/example/project.git \
  --reference-link https://arxiv.org/abs/2401.01234  # replace with the real paper
```

Or let the survey discover a bounded set of related repositories:

```bash
maliang init discovered-repo-survey \
  --template paper.survey \
  --topic "Architectures of autonomous research systems" \
  --discover-repositories \
  --repository-query-budget 4 \
  --repository-max-selected 3
```

Discovery performs metadata/README screening and immutable Git pinning. It
does not execute selected code or recursively crawl repositories mentioned by
their documentation.

For a new experiment paper, select it explicitly:

```bash
maliang init empirical-study \
  --template paper.empirical \
  --topic "A controlled intervention" \
  --hypothesis "The treatment improves the fixed primary metric."
```

Use `--experiment-authoring prescribed` when the operator supplies the protocol
and runner. Use `paper.empirical-import` only for an existing audited
MrMaLiang-compatible result manifest, not for figures or claims in an upstream
repository.

## Release-ready flagship runbooks

Use the dedicated runbook for the chosen template before creating a real run:

- [Flagship runbook hub](./flagships/README.md)
- [Paper flagship presets](./flagships/paper-flagship-presets.md)
- [Long survey](./flagships/long-agentic-survey.md)
- [Long GitHub paper](./flagships/repository-survey.md)
- [Nanochat agentic empirical paper](./flagships/nanochat-agentic-empirical-paper.md)
- [Self-play autonomous empirical paper](./flagships/self-play-autonomous-empirical-paper.md)

The survey paths are the safest first live runs. The empirical paths are
executable release candidates: use `maliang preflight <workspace>`, review both
approval gates, and start on locally controlled compute. The older standalone
Nanochat, self-play, and ProteinGym prescribed-runner examples remain incubating.
Follow [Remote GPU with Modal](./remote-gpu-modal.md) only when a reviewed remote
adapter—not an agentic local entrypoint—is selected.
