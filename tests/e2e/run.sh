#!/usr/bin/env bash
# Integration test: real OpenClaw gateway + this plugin + the OneBot v11 stub + a fake
# OpenAI-compatible model. Runs in GitHub Actions only (see .github/workflows/ci.yml).
#
# Preconditions (done by the workflow):
#   - `openclaw` (pinned version) installed globally, Node 24
#   - plugin built: dist/ exists
#   - python deps: pip install tests/_vendor/onebot_stub
#
# Outputs under $E2E_OUT (default tests/e2e/out): gateway.log, fake-llm.jsonl,
# recordings/{openclaw.jsonl,report.md,report.json}, plugin-inspect.txt
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/tests/e2e"
OUT="${E2E_OUT:-$HERE/out}"
SCENARIO="${E2E_SCENARIO:-$ROOT/tests/scenarios/openclaw-phase1.yaml}"
CONFIG="${E2E_CONFIG:-$HERE/openclaw.ci.json}"   # M-350: openclaw.ci.room-event.json for phase 2
rm -rf "$OUT"
mkdir -p "$OUT/recordings"

export OPENCLAW_STATE_DIR="$OUT/state"
export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
export OPENCLAW_GATEWAY_TOKEN="ci-gateway-$(python3 -c 'import secrets;print(secrets.token_hex(16))')"
export OPENCLAW_ONEBOT_TOKEN="ci-onebot-$(python3 -c 'import secrets;print(secrets.token_hex(16))')"
export LITELLM_API_KEY="sk-fake-ci"
export OPENCLAW_NO_AUTO_UPDATE=1
export DO_NOT_TRACK=1
install -d -m 700 "$OPENCLAW_STATE_DIR"

# ── Stage the plugin the way the image does: dist + manifest + production deps, and
#    node_modules/openclaw pointing at the host install (no second SDK copy).
PLUGIN_DIR="$OUT/plugin/openclaw-onebot"
mkdir -p "$PLUGIN_DIR"
cp -R "$ROOT/dist" "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/openclaw.plugin.json" "$PLUGIN_DIR/"
(cd "$PLUGIN_DIR" && npm ci --omit=dev --omit=peer --ignore-scripts --no-audit --no-fund --loglevel=error)
HOST_OPENCLAW="$(npm root -g)/openclaw"
test -f "$HOST_OPENCLAW/package.json"
ln -sfn "$HOST_OPENCLAW" "$PLUGIN_DIR/node_modules/openclaw"
rm -f "$PLUGIN_DIR/package-lock.json"

python3 - "$CONFIG" "$OPENCLAW_CONFIG_PATH" "$PLUGIN_DIR" <<'PY'
import json, sys
src, dst, plugin_dir = sys.argv[1:4]
cfg = json.load(open(src, encoding="utf-8"))
cfg["plugins"]["load"]["paths"] = [plugin_dir]
with open(dst, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, ensure_ascii=False, indent=2)
PY
chmod 600 "$OPENCLAW_CONFIG_PATH"

pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

python3 "$HERE/fake_llm.py" --port 4000 --log "$OUT/fake-llm.jsonl" >"$OUT/fake-llm.stdout.log" 2>&1 &
pids+=($!)

for _ in $(seq 1 50); do
  curl -fsS http://127.0.0.1:4000/healthz >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS http://127.0.0.1:4000/v1/models

openclaw --version | tee "$OUT/openclaw-version.txt"
openclaw plugins inspect openclaw-onebot >"$OUT/plugin-inspect.txt" 2>&1 || true
openclaw plugins list --enabled --verbose >>"$OUT/plugin-inspect.txt" 2>&1 || true

openclaw gateway run --port 18789 --bind loopback >"$OUT/gateway.log" 2>&1 &
pids+=($!)
gateway_pid=$!

ready=0
for _ in $(seq 1 180); do
  if ! kill -0 "$gateway_pid" 2>/dev/null; then
    echo "gateway exited early"; tail -n 200 "$OUT/gateway.log"; exit 1
  fi
  if curl -fsS http://127.0.0.1:18789/healthz >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo "gateway not healthy after 180s"; tail -n 200 "$OUT/gateway.log"; exit 1
fi
echo "gateway healthy"

status=0
onebot-stub run \
  --scenario "$SCENARIO" \
  --targets "$HERE/targets.yaml" \
  --out "$OUT/recordings" \
  --wait-ready 180s \
  --linger 30s \
  --window 15s || status=$?

echo "---- stub report ----"
cat "$OUT/recordings/report.md" || true
echo "---- gateway log (onebot lines) ----"
grep -i "onebot" "$OUT/gateway.log" | tail -n 80 || true

if [ "$status" != 0 ]; then
  echo "onebot-stub exited with $status"; tail -n 200 "$OUT/gateway.log"; exit "$status"
fi
python3 "$HERE/check_report.py" "$OUT/recordings/report.json" --target openclaw
if [ -n "${E2E_EXPECT_ROOM_EVENTS:-}" ]; then
  # Phase 2: the unmentioned group messages must have reached the agent as room events
  # (silence because of the classification, not because the bridge dropped them).
  n=$(grep -c "ChatType=group, kind=room_event" "$OUT/gateway.log" || true)
  echo "room_event dispatches: $n (expected >= $E2E_EXPECT_ROOM_EVENTS)"
  [ "$n" -ge "$E2E_EXPECT_ROOM_EVENTS" ] || { echo "FAIL: too few room_event dispatches"; exit 1; }
fi
