# Fake dry run of the frozen evaluation

- date: 2026-10-19T03:06:49Z
- candidate: MalaClaw 30da9ba, MrMaLiang 36dab1e
- model: fake (/Users/ll/Documents/Zhiyuan Liu/github/MrMaLiang/tests/fakes/fake_claude.py); trap claude on PATH

| case | arm | exit | delivery | manuscript sha256 | usage known | result |
|---|---|---|---|---|---|---|
| codebase | wrapper | 0 | complete | d6c479c0795e7c0e | True | `runs/20261019T030650Z-codebase-wrapper/result.json` |
| codebase | baseline | 0 | files | 6f6ca2ee3b2cae93 | True | `runs/20261019T030651Z-codebase-baseline/result.json` |
| conflicting | wrapper | 0 | complete | 7c59760f680c4021 | True | `runs/20261019T030652Z-conflicting-wrapper/result.json` |
| conflicting | baseline | 0 | files | 391eaa6fdd032c3a | True | `runs/20261019T030654Z-conflicting-baseline/result.json` |

Real claude invoked: no.
