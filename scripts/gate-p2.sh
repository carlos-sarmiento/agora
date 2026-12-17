#!/usr/bin/env bash
# MCP + upload shell gate. Boots a dev server against a temp data dir, exercises
# the MCP endpoint + upload endpoint end-to-end via curl. Every /mcp curl sends
# the dual Accept header + bearer. Exits non-zero on any mismatch.
set -euo pipefail

ACCEPT='application/json, text/event-stream'
# BASE and TOKEN are overridable via env so the SAME assertions can run against
# a container image instead of a locally-booted dev server. Defaults keep
# the standalone dev-server behavior unchanged. GATE_EXTERNAL=1 skips the dev-server
# boot and points every curl at an already-running server (the container).
TOKEN="${GATE_TOKEN:-gate-token-0123456789abcd}"
BASE="${GATE_BASE:-http://127.0.0.1:8711}"
MCP="$BASE/mcp"
UP="$BASE/upload"

WORK="$(mktemp -d)"

fail() { echo "GATE FAIL: $*" >&2; cleanup; exit 1; }
pass() { echo "  ok: $*"; }

SERVER_PID=""
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

if [ "${GATE_EXTERNAL:-0}" != "1" ]; then
  CONFIG="$WORK/config.yaml"
  cat >"$CONFIG" <<YAML
public_origin: $BASE
port: 8711
data_dir: $WORK
default_ttl: 7d
max_ttl: 30d
agents:
  gate-agent:
    token: $TOKEN
YAML

  # Boot the dev server.
  AGORA_CONFIG="$CONFIG" pnpm exec tsx src/main.ts >"$WORK/server.log" 2>&1 &
  SERVER_PID=$!
fi

# Wait for readiness (works for both the local boot and an external container).
for i in $(seq 1 50); do
  if curl -sf -o /dev/null "$BASE/nope" 2>/dev/null || curl -s -o /dev/null "$BASE/nope" 2>/dev/null; then
    break
  fi
  sleep 0.2
  if [ "$i" = "50" ]; then
    if [ -n "$SERVER_PID" ]; then
      fail "server did not start; log:\n$(cat "$WORK/server.log")"
    else
      fail "server at $BASE did not become ready"
    fi
  fi
done

mcp() {
  # $1 = JSON-RPC body; echoes response body.
  curl -s -X POST "$MCP" \
    -H "Accept: $ACCEPT" \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $TOKEN" \
    -d "$1"
}

# tools/call helper: $1 = tool name, $2 = arguments JSON object.
call() {
  mcp "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
}

# Extract the tool result text (the inner JSON string) from a tools/call reply.
result_text() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(j.result?.content?.[0]?.text ?? "")})'
}

echo "== 1. initialize =="
INIT="$(mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"gate","version":"0"}}}')"
echo "$INIT" | grep -q '"protocolVersion"' || fail "initialize did not return protocolVersion: $INIT"
pass "initialize"

echo "== 2. tools/list == EXACTLY 5 tools =="
LIST="$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')"
COUNT="$(echo "$LIST" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write(String((j.result?.tools??[]).length))})')"
[ "$COUNT" = "5" ] || fail "expected 5 tools, got $COUNT: $LIST"
pass "tools/list = 5"

echo "== 3. upload + publish_artifact upload_handle => url =="
HELLO="$WORK/hello.txt"
printf 'hello world' >"$HELLO"
HANDLE_HELLO="$(curl -s -X POST "$UP" -H "Authorization: Bearer $TOKEN" --data-binary @"$HELLO" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).handle ?? "")})')"
[ -n "$HANDLE_HELLO" ] || fail "upload returned no handle for hello"
PUB="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"hello.txt\",\"upload_handle\":\"$HANDLE_HELLO\",\"description\":\"gate test\"}" | result_text)"
echo "$PUB" | grep -q '"url"' || fail "publish did not return url: $PUB"
URL="$(echo "$PUB" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).url)})')"
pass "publish => $URL"

echo "== 4. raw bytes match =="
RAW="$(curl -s "$URL?raw=1")"
[ "$RAW" = "hello world" ] || fail "raw bytes mismatch: got '$RAW'"
pass "raw bytes exact"

echo "== 5. wrong bearer => 401 =="
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$MCP" -H "Accept: $ACCEPT" -H "Content-Type: application/json" -H "Authorization: Bearer wrong-token-xxxxxxxxx" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}')"
[ "$CODE" = "401" ] || fail "wrong bearer expected 401, got $CODE"
pass "wrong bearer => 401"

echo "== 6. no content arg => bad_request =="
ERR="$(call publish_artifact '{"project":"gate","name":"x.txt","description":"no content"}' | result_text)"
echo "$ERR" | grep -q '"bad_request"' || fail "expected bad_request: $ERR"
pass "no content => bad_request"

echo "== 7. ttl_days 40 => invalid_ttl (30-day maximum) =="
TTL_FILE="$WORK/ttl.txt"
printf x >"$TTL_FILE"
TTL_HANDLE="$(curl -s -X POST "$UP" -H "Authorization: Bearer $TOKEN" --data-binary @"$TTL_FILE" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).handle ?? "")})')"
ERR="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"ttl.txt\",\"upload_handle\":\"$TTL_HANDLE\",\"description\":\"ttl\",\"ttl_days\":40}" | result_text)"
echo "$ERR" | grep -q '"invalid_ttl"' || fail "expected invalid_ttl: $ERR"
pass "ttl 40 => invalid_ttl"

echo "== 8. conflict flow =="
AGAIN="$WORK/again.txt"
printf again >"$AGAIN"
AGAIN_HANDLE="$(curl -s -X POST "$UP" -H "Authorization: Bearer $TOKEN" --data-binary @"$AGAIN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).handle ?? "")})')"
CONFLICT="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"hello.txt\",\"upload_handle\":\"$AGAIN_HANDLE\",\"description\":\"dup\"}" | result_text)"
echo "$CONFLICT" | grep -q '"conflict"' || fail "expected conflict: $CONFLICT"
echo "$CONFLICT" | grep -q '"existing"' || fail "conflict missing existing metadata: $CONFLICT"
pass "conflict carries existing"
AGAIN2_HANDLE="$(curl -s -X POST "$UP" -H "Authorization: Bearer $TOKEN" --data-binary @"$AGAIN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).handle ?? "")})')"
OVER="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"hello.txt\",\"upload_handle\":\"$AGAIN2_HANDLE\",\"description\":\"dup\",\"overwrite\":true}" | result_text)"
echo "$OVER" | grep -q '"url"' || fail "overwrite did not succeed: $OVER"
pass "overwrite:true succeeds"

echo "== 9. POST /upload 200KB => handle =="
UPFILE="$WORK/up.bin"
head -c 204800 /dev/urandom >"$UPFILE"
UPRES="$(curl -s -X POST "$UP" -H "Authorization: Bearer $TOKEN" --data-binary @"$UPFILE")"
HANDLE="$(echo "$UPRES" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).handle ?? "")})')"
[ -n "$HANDLE" ] || fail "upload returned no handle: $UPRES"
pass "upload => handle $HANDLE"

echo "== 10. publish via handle => bytes match =="
PUBH="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"big.pdf\",\"upload_handle\":\"$HANDLE\",\"description\":\"via handle\"}" | result_text)"
echo "$PUBH" | grep -q '"url"' || fail "publish via handle failed: $PUBH"
HURL="$(echo "$PUBH" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).url)})')"
curl -s "$HURL?raw=1" -o "$WORK/got.bin"
if command -v sha256sum >/dev/null; then
  A="$(sha256sum "$UPFILE" | cut -d' ' -f1)"
  B="$(sha256sum "$WORK/got.bin" | cut -d' ' -f1)"
else
  A="$(shasum -a 256 "$UPFILE" | cut -d' ' -f1)"
  B="$(shasum -a 256 "$WORK/got.bin" | cut -d' ' -f1)"
fi
[ "$A" = "$B" ] || fail "handle publish bytes mismatch: $A != $B"
pass "handle publish bytes match"

echo "== 11. same handle again => bad_handle =="
AGAIN="$(call publish_artifact "{\"project\":\"gate\",\"name\":\"big2.pdf\",\"upload_handle\":\"$HANDLE\",\"description\":\"reuse\"}" | result_text)"
echo "$AGAIN" | grep -q '"bad_handle"' || fail "expected bad_handle on reuse: $AGAIN"
pass "handle reuse => bad_handle"

echo "== 12. GET /mcp => 405 =="
CODE="$(curl -s -o /dev/null -w '%{http_code}' "$MCP" -H "Accept: $ACCEPT")"
[ "$CODE" = "405" ] || fail "GET /mcp expected 405, got $CODE"
pass "GET /mcp => 405"

echo
echo "GATE P2: ALL CHECKS PASSED"
