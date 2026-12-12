#!/usr/bin/env bash
# Installed-package acceptance (mechanics only, fake model): build both wheels, install the CLI with
# `uv tool install` into a temp tool dir, and run the public journeys from outside both checkouts.
# This does not qualify the real adapter or measure writing quality.
set -euo pipefail
PROJECT=$(cd "$(dirname "$0")/.." && pwd)   # this checkout, whatever its folder is called
MALACLAW=$(cd "$PROJECT/../MalaClaw" && pwd)
TMP=$(mktemp -d)
KEEP=${KEEP_INSTALL_TEST:-}
trap '[ -n "$KEEP" ] && echo "kept $TMP" || { chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"; }' EXIT
step() { echo "== $*"; }
fail() { echo "FAIL: $*"; exit 1; }

uv build -q --wheel --out-dir "$TMP/dist" "$MALACLAW"
uv build -q --wheel --out-dir "$TMP/dist" "$PROJECT"
export UV_TOOL_DIR="$TMP/tools" UV_TOOL_BIN_DIR="$TMP/bin"
uv tool install -q --no-sources --with "$(ls "$TMP"/dist/malaclaw-*.whl)" "$(ls "$TMP"/dist/mrmaliang-*.whl)"
M="$TMP/bin/maliang"
PY="$UV_TOOL_DIR/mrmaliang/bin/python"
# This install ignores uv.lock, so record what the version ranges resolved to.
step "installed versions"
"$PY" --version
uv pip list --python "$PY"

# A trap `claude` first on PATH: if anything reaches for the real CLI, the marker appears.
mkdir -p "$TMP/trap"
printf '#!/bin/sh\ntouch "%s/REAL_CLAUDE_INVOKED"\nexit 1\n' "$TMP" > "$TMP/trap/claude"
chmod +x "$TMP/trap/claude"
export PATH="$TMP/trap:$PATH"
export MALACLAW_FORBID_REAL_CLAUDE=1

mkdir "$TMP/work" && cd "$TMP/work"
printf '# Results\n\nModel A had latency 4 ms.\nModel B had latency 7 ms.\n' > results.md
export MALACLAW_HOME="$TMP/home with space"
export MALIANG_CLAUDE="$PROJECT/tests/fakes/fake_claude.py"
export MALACLAW_ALLOW_TEST_QUALIFICATION=1
case "$("$PY" -c 'import mrmaliang, malaclaw; print(mrmaliang.__file__, malaclaw.__file__)')" in
  *"$PROJECT"*|*"$MALACLAW"*) fail "installed package resolves to the source checkout";;
esac
"$PY" -c 'from malaclaw import qualify; from malaclaw.home import get_home; from malaclaw.adapters.claude_code import ClaudeCodeAdapter; import os; qualify.write_test_qualification(get_home().ensure(), ClaudeCodeAdapter(executable=os.environ["MALIANG_CLAUDE"]))'
PANDOC=${PANDOC:-$(command -v pandoc || true)}
if [ -n "$PANDOC" ]; then "$M" doctor --pandoc "$PANDOC"; else echo "pandoc unavailable: HTML/PDF steps reported as unavailable"; fi

w() { "$PY" - "$@" <<'PYEOF'
import json, sys
files = json.loads(sys.argv[1])
print(json.dumps(files))
PYEOF
}
MS='# Introduction {#sec:intro}\n\nLatency was 4 ms [@src01, ll. 3].\n\n# Discussion\n\nModel B is slower, see @tbl:t and @sec:intro.\n\n{{table:t}}\n'
COMPLETION='{"title": "Latency", "sections": ["Introduction", "Discussion"], "central_claims": []}'
TSPEC='{"caption": "Latency by model.", "columns": [{"name": "model", "kind": "text"}, {"name": "ms", "kind": "number", "units": "ms"}]}'
TPROV='{"rows": [{"rows": "all", "source_key": "src01", "locator": "ll. 3-4"}]}'
export FAKE_CLAUDE_WRITE=$("$PY" -c "import json,sys; print(json.dumps({'out/manuscript.md': sys.argv[1].replace('\\\\n','\n'), 'out/completion.json': sys.argv[2], 'out/assets/tables/t/table.csv': 'model,ms\nA,4\nB,7\n', 'out/assets/tables/t/spec.json': sys.argv[3], 'out/assets/tables/t/provenance.json': sys.argv[4]}))" "$MS" "$COMPLETION" "$TSPEC" "$TPROV")

step "asset-bearing draft"
OUT=$("$M" draft "How fast is model A?" --sources results.md); echo "$OUT"
RID=$(echo "$OUT" | head -1 | cut -d' ' -f1)
MSP=$(echo "$OUT" | sed -n 's/^  manuscript (complete): //p')
[ -f "$MSP" ] || fail "no complete manuscript"
grep -q "Latency by model" "$MSP" || fail "table not inserted"

step "research review, partial then continued"
ROWS1='{"finding_id":"c1","obligation":"classify:s:1","classification":"attributed_finding","central":true}
{"finding_id":"c2","obligation":"classify:s:2","classification":"interpretation"}'
export FAKE_CLAUDE_WRITE=$("$PY" -c "import json,sys; print(json.dumps({'out/review/ledger.jsonl': sys.argv[1]+'\n', 'out/review/report.md': '# R'}))" "$ROWS1")
set +e; "$M" research-review "$RID"; RC=$?; set -e
[ "$RC" = 3 ] || fail "expected partial research review (exit 3), got $RC"
"$PY" - "$RID" > "$TMP/rest.json" <<'PYEOF'
import json, sys
from malaclaw.home import get_home
from mrmaliang import export
from mrmaliang.items import inventory
from malaclaw import artifacts
v = export.current_version(get_home(), sys.argv[1]); meta = json.loads((v / "export.json").read_text())
out = artifacts.artifact_path(get_home(), meta["artifact_sha"])
it = inventory((out / "manuscript.md").read_text(), out)
cov = json.loads((v / "review" / "coverage.json").read_text())["remaining"]
ev = [{"source_key": "src01", "locator": "ll. 3-4"}]
citations = {c.id: [{"source_key": c.key, "locator": c.locator}] for c in it.citations}
rows = []
for n, ob in enumerate(cov):
    if ob.startswith("classify:"):
        rows.append({"finding_id": f"r{n}", "obligation": ob, "classification": "non_claim"})
    else:
        rows.append({"finding_id": f"r{n}", "obligation": ob, "verdict": "supported",
                     "evidence": citations.get(ob, ev), "explanation": "matches"})
print(json.dumps({"out/review/ledger.jsonl": "".join(json.dumps(r) + "\n" for r in rows), "out/review/report.md": "# R2"}))
PYEOF
export FAKE_CLAUDE_WRITE=$(cat "$TMP/rest.json")
"$M" research-review "$RID" --continue || fail "continuation did not complete coverage"

step "interrupted revision, then resume"
export FAKE_CLAUDE_SCENARIO=quota
export FAKE_CLAUDE_WRITE=$("$PY" -c "import json,sys; print(json.dumps({'out/manuscript.md': sys.argv[1].replace('\\\\n','\n').replace('slower', 'clearly slower')}))" "$MS")
set +e; OUT=$("$M" revise "$RID" --request "Say clearly."); set -e; echo "$OUT"
REV=$(echo "$OUT" | head -1 | cut -d' ' -f1)
echo "$OUT" | grep -q "provider_quota" || fail "revision was not interrupted"
unset FAKE_CLAUDE_SCENARIO
export FAKE_CLAUDE_WRITE='{"out/changes.md": "- clearer"}'
"$M" resume "$REV" || fail "revision resume failed"
"$M" status "$RID" | tee "$TMP/status.txt"
grep -q "v2: revision complete" "$TMP/status.txt" || fail "no revised version"
grep -q "clearly slower" "$MALACLAW_HOME/exports/$RID/v2/manuscript.source.md" || fail "resumed revision lost saved text"

if [ -n "$PANDOC" ]; then
  step "package: failed PDF engine, then retried after repair"
  "$PY" -c "import json,os; p=os.path.join(os.environ['MALACLAW_HOME'],'tools.json'); d=json.load(open(p)); d['pdf_engine']={'name':'xelatex','path':'/usr/bin/false','sha256':__import__('mrmaliang.tools',fromlist=['x']).sha_file('/usr/bin/false')}; json.dump(d,open(p,'w'))"
  set +e; "$M" package "$RID"; RC=$?; set -e
  [ "$RC" = 4 ] || fail "expected failed package (exit 4)"
  "$M" doctor --pandoc "$PANDOC" >/dev/null
  set +e; "$M" package "$RID" > "$TMP/pkg.txt"; RC=$?; set -e
  cat "$TMP/pkg.txt"
  if grep -q "pdf engine: none" <("$M" doctor --pandoc "$PANDOC"); then
    # Without an engine the package is delivered but its build is reported as failed (exit 4).
    [ "$RC" = 4 ] && grep -q "html: ok" "$TMP/pkg.txt" || fail "expected an HTML-only package (exit 4), got $RC"
    echo "PDF engine unavailable on this machine: PDF step reported as unavailable"
  else
    [ "$RC" = 0 ] && grep -q "pdf: ok" "$TMP/pkg.txt" || fail "package retry did not produce a PDF"
    PDF="$MALACLAW_HOME/exports/$RID/v2/package/manuscript.pdf"
    [ -s "$PDF" ] || fail "missing PDF"
    [ -n "${INSPECT_DIR:-}" ] && cp "$PDF" "$INSPECT_DIR/acceptance.pdf"
  fi
fi

step "standalone render stays offline (real Pandoc and Tectonic, loopback proxies)"
"$PY" "$PROJECT/scripts/offline_render_check.py" "$TMP/bin/mrmaliang" | tee "$TMP/offline.txt"
grep -qE "^offline: (ok|skipped)" "$TMP/offline.txt" || fail "offline render check failed"

[ ! -e "$TMP/REAL_CLAUDE_INVOKED" ] || fail "the real claude CLI was invoked"
echo "INSTALL TEST PASSED"
