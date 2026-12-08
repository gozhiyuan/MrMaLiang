#!/usr/bin/env bash
# Fake dry run of the frozen paired evaluation: installs the candidate wheels outside the checkouts and runs
# every frozen case with both arms through evaluation/run_case.py using the fake model. A trap `claude` on
# PATH proves that no real model can be reached. Writes evaluation/dry-run-record.md.
set -euo pipefail
EVAL=$(cd "$(dirname "$0")" && pwd)
PROJECT=$(cd "$EVAL/.." && pwd)   # this checkout, whatever its folder is called
MALACLAW=$(cd "$PROJECT/../MalaClaw" && pwd)
TMP=$(mktemp -d)
trap 'chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT
uv build -q --wheel --out-dir "$TMP/dist" "$MALACLAW"
uv build -q --wheel --out-dir "$TMP/dist" "$PROJECT"
export UV_TOOL_DIR="$TMP/tools" UV_TOOL_BIN_DIR="$TMP/bin"
uv tool install -q --no-sources --with "$(ls "$TMP"/dist/malaclaw-*.whl)" "$(ls "$TMP"/dist/mrmaliang-*.whl)"
mkdir -p "$TMP/trap"
printf '#!/bin/sh\ntouch "%s/REAL_CLAUDE_INVOKED"\nexit 1\n' "$TMP" > "$TMP/trap/claude"; chmod +x "$TMP/trap/claude"
export PATH="$TMP/trap:$PATH"
FAKE="$PROJECT/tests/fakes/fake_claude.py"
RECORD="$EVAL/dry-run-record.md"
{
  echo "# Fake dry run of the frozen evaluation"
  echo
  echo "- date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "- candidate: MalaClaw $(git -C "$MALACLAW" rev-parse --short HEAD), MrMaLiang $(git -C "$PROJECT" rev-parse --short HEAD)"
  echo "- model: fake ($FAKE); trap claude on PATH"
  echo
  echo "| case | arm | exit | delivery | manuscript sha256 | usage known | result |"
  echo "|---|---|---|---|---|---|---|"
} > "$RECORD"
for CASE in codebase conflicting; do
  if [ "$CASE" = codebase ]; then
    MS='# Scheduling {#sec:s}\n\nDecode batches are sorted by request uid [@repo, python/minisgl/scheduler/decode.py:34-35].\n'
  else
    MS='# Throughput {#sec:t}\n\nNote A reports 4,120 tokens per second [@src01, ll. 5] while note B reports 3,310 [@src02, ll. 5].\n'
  fi
  export FAKE_CLAUDE_WRITE=$(python3 -c "import json,sys; print(json.dumps({'out/manuscript.md': sys.argv[1].replace('\\\\n','\n'), 'out/completion.json': json.dumps({'title': 'Dry run', 'sections': ['One']})}))" "$MS")
  for ARM in wrapper baseline; do
    OUT=$(python3 "$EVAL/run_case.py" "$CASE" "$ARM" --maliang "$TMP/bin/maliang" --fake "$FAKE") || { echo "FAIL: $CASE $ARM"; exit 1; }
    python3 - "$OUT" "$RECORD" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
u = r.get("usage", {})
known = u.get("known") if "known" in u else all(v.get("known") for v in u.values()) if u else None
line = f"| {r['case']} | {r['arm']} | {r['exit_code']} | {r['delivery']} | {(r['manuscript_sha256'] or '-')[:16]} | {known} | `{sys.argv[1].split('evaluation/')[-1]}` |\n"
open(sys.argv[2], "a").write(line)
PY
  done
done
[ ! -e "$TMP/REAL_CLAUDE_INVOKED" ] || { echo "FAIL: real claude invoked"; exit 1; }
echo >> "$RECORD"; echo "Real claude invoked: no." >> "$RECORD"
cat "$RECORD"
echo "DRY RUN PASSED"
