#!/bin/bash
# The page's regression suites (Playwright, made-up data only; nothing touches a real account).
# Builds every test page from the current template, then runs every suite, one at a time.
# usage: bash tests/page/run-all.sh            (from anywhere)
#        bash tests/page/run-all.sh cache bar  (only the named suites)
# Needs Node 22 or newer, Python 3 and the Playwright pinned in package.json with its Chromium:
#   (cd tests/page && npm ci && npx playwright install chromium)
# Exits 0 only when every suite ran and passed. A suite fails on a non-zero exit status, a FAIL or CRASH
# line anywhere in its output, a missing summary line, or the time cap. Full output: tests/page/out/logs/.
set -u
# macOS has no timeout(1). Keep the same 400s cap: perl's alarm survives exec and stops the suite.
if ! command -v timeout >/dev/null 2>&1; then
  timeout() { local s="$1"; shift; perl -e 'alarm shift; exec @ARGV or die $!' "$s" "$@"; }
fi
CAP="${SUITE_TIMEOUT:-400}"
S="$(cd "$(dirname "$0")" && pwd)"; R="$(cd "$S/../.." && pwd)"; T=$R/skills/chatterbuilt-mail-setup/assets/chatterbuilt-mail.template.html
O="$S/out"; L="$O/logs"; mkdir -p "$L"
fails=0; broken=0; ran=0; failed=""; KNOWN=" "
# harness_att.js renders a PDF with pdfjs-dist from tests/page/node_modules. Playwright is pinned there too.
# Both are devDependencies. npm omits those when NODE_ENV=production unless --include=dev.
{ [ -f "$S/node_modules/pdfjs-dist/build/pdf.min.js" ] && [ -f "$S/node_modules/playwright/package.json" ]; } || (cd "$S" && npm ci --include=dev --no-audit --no-fund >/dev/null 2>&1) || { echo "INSTALL FAIL tests/page (npm ci)"; broken=$((broken+1)); }
# Every suite needs the browser. Say so once, instead of forty crashes.
(cd "$S" && node -e 'require("playwright").chromium.launch().then((b) => b.close()).catch((e) => { console.log(String(e.message).split("\n")[0]); process.exit(1); })') || { echo "Playwright could not start Chromium. Run: (cd tests/page && npm ci && npx playwright install chromium)"; exit 1; }
cd "$R"
for c in mark_native:mark demo:demo cc:cc composio:composio gx:gx all:all hosted:hosted bridge:bridge setup:setup setup-composio:setup-composio setup-native:setup-native setup-bare:setup-bare setup-xss:setup-xss; do python3 scripts/build.py "$T" "$S/configs/${c%%:*}.config.js" "$O/${c##*:}.html" >/dev/null || { echo "BUILD FAIL $c"; broken=$((broken+1)); }; done
python3 scripts/build.py "$T" examples/config.full.example.js "$O/example.html" >/dev/null || { echo "BUILD FAIL example"; broken=$((broken+1)); }
cd "$O"
ONLY=" $* "
# The whole output goes to a log, so a failure printed early is still seen, and node's exit status is kept.
run() { local name=$1; shift; KNOWN="$KNOWN$name "; if [ -n "${ONLY// /}" ] && [[ "$ONLY" != *" $name "* ]]; then return; fi
  local log="$L/$name.log" t0=$SECONDS rc=0 why="" line bad
  { timeout "$CAP" node "$@" >"$log" 2>&1; } 2>/dev/null || rc=$?
  line=$(grep -aE "passed|PASSED|FAILED|CRASH" "$log" | tail -1); bad=$(grep -acE "^FAIL|CRASH" "$log")
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 142 ]; then why="timed out after ${CAP}s"; elif [ "$rc" -ne 0 ]; then why="exit status $rc"; fi
  if [ "$bad" -gt 0 ]; then why="${why:+$why, }$bad FAIL or CRASH lines"; fi
  if [ -z "$line" ]; then why="${why:+$why, }no summary line"; fi
  ran=$((ran+1)); echo "$name: ${line:-no result} ($((SECONDS-t0))s)"
  if [ -n "$why" ]; then fails=$((fails+1)); failed="$failed $name"; echo "  FAILED $name: $why. Full output: $log"; grep -aE "^FAIL|CRASH" "$log" | head -20 | cut -c1-400 | sed 's/^/  /'; fi
  # Some older suites print page errors without counting them. Show them; they do not fail the run.
  if grep -aq "^ERRORS:" "$log" && ! grep -aqE "^ERRORS: *none" "$log"; then echo "  WARN $name printed page errors. See $log"; fi; }
run harness $S/harness.js $O/mark.html $O/o_h
run hub $S/harness_hub.js $O/mark.html $O/o_hub
run page-mark $S/harness_page.js $O/mark.html $O/o_pm
run page-example $S/harness_page.js $O/example.html $O/o_pe
run unsub $S/harness_unsub.js $O/demo.html $O/o_u
run fixes $S/harness_fixes.js $O/demo.html $O/o_f
run panel $S/harness_panel.js $O/demo.html $O/o_p
run retry $S/harness_retry.js $O/demo.html $O/o_r
run panes $S/harness_panes.js $O/demo.html $O/o_pn
run resize $S/harness_resize.js $O/demo.html $O/o_rs
run composio $S/harness_composio.js $O/composio.html $O/o_c
run gx $S/harness_gx.js $O/gx.html $O/o_gx
run att $S/harness_att.js $O/demo.html $O/gx.html $O/o_att
run all $S/harness_all.js $O/all.html $O/o_all
run bridge $S/harness_bridge.js $O/bridge.html $O/o_br
run ui $S/harness_ui.js $O/demo.html $O/o_ui
run triage $S/harness_triage.js $O/demo.html $O/o_tri
run cc $S/harness_cc.js $O/cc.html $O/demo.html $O/gx.html $O/o_cc
run drafts $S/harness_drafts.js $O/demo.html $O/gx.html $O/o_dr $O/cc.html
run multi $S/harness_multi.js $O/demo.html $O/gx.html $O/o_mu
run sig $S/harness_sig.js $O/demo.html $O/gx.html $O/o_sig
run from $S/harness_from.js $O/demo.html $O/gx.html $O/o_from
run compose $S/harness_compose.js $O/demo.html $O/o_comp
run refresh $S/harness_refresh.js $O/demo.html $O/o_ref
run then $S/harness_then.js $O/cc.html $O/o_then
run view $S/harness_view.js $O/demo.html $O/all.html $O/o_view
run delete $S/harness_delete.js $O/demo.html $O/gx.html $O/o_del
run review $S/harness_review.js $O/demo.html $O/gx.html $O/o_rev
run rte $S/harness_rte.js $O/demo.html $O/gx.html $O/o_rte
run speed $S/harness_speed.js $O/demo.html $O/gx.html $O/o_speed
run dattach $S/harness_dattach.js $O/demo.html $O/gx.html $O/o_dattach
run dprompt $S/harness_dprompt.js $O/demo.html $O/o_dprompt
run dbatch $S/harness_dbatch.js $O/demo.html $O/gx.html $O/o_dbatch
run bar $S/harness_bar.js $O/demo.html $O/o_bar 1500x760 840x760 390x844
run cache $S/harness_cache.js $O/demo.html $O/gx.html $O/o_cache
run dcache $S/harness_dcache.js $O/demo.html $O/all.html $O/o_dcache
run dfrom $S/harness_dfrom.js $O/all.html $O/demo.html $O/o_dfrom
run hosted $S/harness_hosted.js $O/hosted.html $O/o_hstd
run setup $S/harness_setup.js $O/setup.html $O/setup-composio.html $O/setup-native.html $O/setup-bare.html $O/setup-xss.html $O/o_setup
run app $S/harness_app.js $O/o_app
run serverpages $S/harness_serverpages.js $O/o_serverpages
for n in "$@"; do [[ "$KNOWN" == *" $n "* ]] || { echo "NO SUCH SUITE $n"; broken=$((broken+1)); }; done
[ "$ran" -gt 0 ] || [ "$broken" -gt 0 ] || { echo "NO SUITE RAN"; broken=$((broken+1)); }
echo "suites run: $ran"; [ "$broken" -eq 0 ] || echo "other failures (install, build, unknown suite): $broken"
echo "suites with failures: $fails${failed:+ ($failed )}"; exit $(( (fails + broken) > 0 ))
