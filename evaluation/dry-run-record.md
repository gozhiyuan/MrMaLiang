# Fake dry run of the frozen evaluation

- date: 2026-10-18T22:38:32Z
- candidate: MalaClaw 1dfc7cb, MrMaLiang 14ba699
- model: fake (/Users/ll/Documents/Zhiyuan Liu/github/MrMaLiang/tests/fakes/fake_claude.py); trap claude on PATH

| case | arm | exit | delivery | manuscript sha256 | usage known | result |
|---|---|---|---|---|---|---|
| codebase | wrapper | 0 | complete | d6c479c0795e7c0e | True | `runs/20261018T223832Z-codebase-wrapper/result.json` |
| codebase | baseline | 0 | files | 6f6ca2ee3b2cae93 | True | `runs/20261018T223833Z-codebase-baseline/result.json` |
| conflicting | wrapper | 0 | complete | 7c59760f680c4021 | True | `runs/20261018T223834Z-conflicting-wrapper/result.json` |
| conflicting | baseline | 0 | files | 391eaa6fdd032c3a | True | `runs/20261018T223835Z-conflicting-baseline/result.json` |

Real claude invoked: no.
