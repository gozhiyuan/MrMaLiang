#!/usr/bin/env bash
# Installed-package acceptance test (mechanics only): build both wheels, install the CLI with
# `uv tool install` into a temp tool dir, and run a draft from outside both checkouts with the
# fake Claude CLI. This does not qualify the real adapter or measure writing quality.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

uv build -q --wheel --out-dir "$TMP/dist" "$REPO/MalaClaw"
uv build -q --wheel --out-dir "$TMP/dist" "$REPO/MrMaLiang"
export UV_TOOL_DIR="$TMP/tools" UV_TOOL_BIN_DIR="$TMP/bin"
uv tool install -q --no-sources --with "$(ls "$TMP"/dist/malaclaw-*.whl)" "$(ls "$TMP"/dist/mrmaliang-*.whl)"

mkdir "$TMP/work" && cd "$TMP/work"
printf '# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n' > results.md
export MALACLAW_HOME="$TMP/home with space"
export MALIANG_CLAUDE="$REPO/MrMaLiang/tests/fakes/fake_claude.py"
export MALACLAW_ALLOW_TEST_QUALIFICATION=1
export FAKE_CLAUDE_WRITE='{"out/manuscript.md": "# Introduction {#sec:intro}\n\nLatency was 4 ms [@src01, ll. 3].\n\n# Discussion\n\nWe interpret this as fast, see @sec:intro.\n", "out/completion.json": "{\"title\": \"Latency\", \"sections\": [\"Introduction\", \"Discussion\"]}"}'

PY="$UV_TOOL_DIR/mrmaliang/bin/python"
case "$("$PY" -c 'import mrmaliang, malaclaw; print(mrmaliang.__file__, malaclaw.__file__)')" in
  *"$REPO"*) echo "FAIL: installed package resolves to the source checkout"; exit 1;;
esac
"$PY" -c 'from malaclaw import qualify; from malaclaw.home import get_home; from malaclaw.adapters.claude_code import ClaudeCodeAdapter; import os; qualify.write_test_qualification(get_home().ensure(), ClaudeCodeAdapter(executable=os.environ["MALIANG_CLAUDE"]))'

OUT=$("$TMP/bin/maliang" draft "How fast is model A?" --sources results.md)
echo "$OUT"
MS=$(echo "$OUT" | sed -n 's/^  manuscript (complete): //p')
[ -n "$MS" ] && [ -f "$MS" ] || { echo "FAIL: no complete manuscript exported"; exit 1; }
grep -q "Latency was 4 ms" "$MS" || { echo "FAIL: manuscript content missing"; exit 1; }
"$TMP/bin/maliang" status
echo "INSTALL TEST PASSED"
