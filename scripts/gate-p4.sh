#!/usr/bin/env bash
# Viewer shell gate (the curl half of the rendering checks; the vitest half is
# test/p4-gate.test.ts). Boots a dev server against a temp data dir,
# publishes the kitchen-sink fixture and a plain doc via MCP, then curls the
# viewer pages. Asserts: the <template> raw source is present on the markdown
# page; the mermaid CDN <script> is present for the kitchen-sink page and ABSENT
# for the plain doc. Exits non-zero on any mismatch.
set -euo pipefail

ACCEPT='application/json, text/event-stream'
TOKEN='gate-token-0123456789abcd'
BASE='http://127.0.0.1:8713'
MCP="$BASE/mcp"
UPLOAD="$BASE/upload"

WORK="$(mktemp -d)"
CONFIG="$WORK/config.yaml"
cat >"$CONFIG" <<YAML
public_origin: $BASE
port: 8713
data_dir: $WORK
default_ttl: 7d
max_ttl: 30d
agents:
  gate-agent:
    token: $TOKEN
YAML

fail() { echo "GATE FAIL: $*" >&2; cleanup; exit 1; }
pass() { echo "  ok: $*"; }

SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# Regenerate the built fixtures (gitignored).
pnpm exec tsx scripts/make-p4-fixtures.ts >/dev/null 2>&1 || fail "fixture generation failed"

# Boot the dev server.
AGORA_CONFIG="$CONFIG" pnpm exec tsx src/main.ts >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

# Wait for readiness (dashboard at /).
for i in $(seq 1 100); do
  if curl -s -o /dev/null "$BASE/" 2>/dev/null; then
    break
  fi
  sleep 0.2
  [ "$i" = "100" ] && fail "server did not start; log:\n$(cat "$WORK/server.log")"
done

# tools/call helper: $1 = tool name, $2 = arguments JSON object; echoes the
# inner tool-result text.
call() {
  curl -s -X POST "$MCP" \
    -H "Accept: $ACCEPT" -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(j.result?.content?.[0]?.text ?? "")})'
}

echo "== 1. upload and publish kitchen-sink.md =="
HANDLE="$(curl -s -X POST "$UPLOAD" \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary @test/fixtures/md/kitchen-sink.md \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).handle ?? ""))')"
[ -n "$HANDLE" ] || fail "upload returned no handle"
PUB="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"kitchen-sink.md\",\"upload_handle\":\"$HANDLE\",\"description\":\"kitchen sink\"}")"
echo "$PUB" | grep -q '"url"' || fail "kitchen-sink publish failed: $PUB"
pass "kitchen-sink published"

echo "== 2. upload and publish a plain doc (no mermaid) =="
PLAIN_FILE="$WORK/plain.md"
printf '# One\n\n## Two\n\n### Three\n\nNo diagram.' >"$PLAIN_FILE"
PLAIN_HANDLE="$(curl -s -X POST "$UPLOAD" \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary @"$PLAIN_FILE" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).handle ?? ""))')"
[ -n "$PLAIN_HANDLE" ] || fail "plain upload returned no handle"
PLAIN="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"plain.md\",\"upload_handle\":\"$PLAIN_HANDLE\",\"description\":\"plain\"}")"
echo "$PLAIN" | grep -q '"url"' || fail "plain publish failed: $PLAIN"
pass "plain doc published"

echo "== 3. kitchen-sink page: <template raw source present =="
SINK_PAGE="$(curl -s "$BASE/gate/kitchen-sink.md")"
echo "$SINK_PAGE" | grep -q '<template data-raw-src>' || fail "no <template raw source on kitchen-sink page"
pass "<template raw source present"

echo "== 4. kitchen-sink page: mermaid CDN script present =="
echo "$SINK_PAGE" | grep -q 'mermaid.esm.min.mjs' || fail "mermaid CDN script missing on kitchen-sink page"
pass "mermaid CDN present for kitchen-sink"

echo "== 5. plain page: mermaid CDN script ABSENT =="
PLAIN_PAGE="$(curl -s "$BASE/gate/plain.md")"
if echo "$PLAIN_PAGE" | grep -q 'mermaid.esm.min.mjs'; then
  fail "mermaid CDN script unexpectedly present on plain page"
fi
pass "mermaid CDN absent for plain doc"

echo "== 6. kitchen-sink page: callouts + shiki dark vars rendered =="
echo "$SINK_PAGE" | grep -q 'callout callout-note' || fail "callout-note missing"
echo "$SINK_PAGE" | grep -q -- '--shiki-dark' || fail "shiki dark vars missing"
pass "callouts + shiki dark vars present"

echo "== 7. dashboard lists the artifact with its description =="
DASH="$(curl -s "$BASE/")"
echo "$DASH" | grep -q 'kitchen sink' || fail "dashboard missing description"
pass "dashboard shows description"

echo
echo "GATE P4: ALL CHECKS PASSED"
