#!/usr/bin/env bash
# Installs what's missing, starts the chat server and shares it on the internet through a Cloudflare tunnel.
#   ./share.sh                     a random https://….trycloudflare.com link, no account needed
#   ./share.sh chat.example.com    your own domain (it must be on Cloudflare); logs in and creates the tunnel the first time
# Env: PORT (default 8080), TUNNEL (tunnel name for a domain, default timarhane). Ctrl+C stops everything it started.
set -euo pipefail
cd "$(dirname "$0")"

DOMAIN=${1:-}
PORT=${PORT:-8080}
TUNNEL=${TUNNEL:-timarhane}
LOGS=$(mktemp -d)
pids=()

die() { echo "✗ $*" >&2; exit 1; }
cleanup() { for p in "${pids[@]-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; wait 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 130' INT TERM

# 1. Install
command -v node >/dev/null || die "Node.js is missing: install it from https://nodejs.org"
[ -d node_modules/ws ] || npm install --no-audit --no-fund
if ! command -v cloudflared >/dev/null; then
  command -v brew >/dev/null || die "cloudflared is missing: install it from https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/"
  brew install cloudflared
fi

# 2. Server: reuse one already on PORT, otherwise start it
up() { curl -s -o /dev/null "http://127.0.0.1:$PORT/"; }
if up; then
  echo "• Server already running on port $PORT"
else
  PORT=$PORT node start.mjs >"$LOGS/server.log" 2>&1 &
  pids+=($!)
  for _ in $(seq 40); do up && break; kill -0 "${pids[0]}" 2>/dev/null || break; sleep 0.25; done
  up || { cat "$LOGS/server.log" >&2; die "The server didn't start"; }
  echo "• Server running on http://localhost:$PORT"
fi

# 3. Tunnel. Our own config file, so the rules in ~/.cloudflared/config.yml can't override --url.
CONFIG=$LOGS/cloudflared.yml
echo "no-autoupdate: true" >"$CONFIG"
run=(cloudflared tunnel --config "$CONFIG" --grace-period 1s)
if [ -z "$DOMAIN" ]; then
  "${run[@]}" --url "http://127.0.0.1:$PORT" >"$LOGS/tunnel.log" 2>&1 &
else
  [ -f "${TUNNEL_ORIGIN_CERT:-$HOME/.cloudflared/cert.pem}" ] || cloudflared tunnel login
  cloudflared tunnel list --name "$TUNNEL" --output json 2>/dev/null | grep -q '"id"' || cloudflared tunnel create "$TUNNEL"
  cloudflared tunnel route dns "$TUNNEL" "$DOMAIN" ||
    die "Couldn't point $DOMAIN at tunnel $TUNNEL. If another tunnel already serves it, run: TUNNEL=<that tunnel> $0 $DOMAIN"
  "${run[@]}" run --url "http://127.0.0.1:$PORT" "$TUNNEL" >"$LOGS/tunnel.log" 2>&1 &
fi
pids+=($!)
CF=$!
echo "• Connecting to Cloudflare…"
for _ in $(seq 60); do grep -q "Registered tunnel connection" "$LOGS/tunnel.log" && break; kill -0 "$CF" 2>/dev/null || break; sleep 0.5; done
grep -q "Registered tunnel connection" "$LOGS/tunnel.log" || { tail -20 "$LOGS/tunnel.log" >&2; die "The tunnel didn't connect"; }

if [ -n "$DOMAIN" ]; then URL=https://$DOMAIN; else URL=$(grep -oE 'https://[-a-z0-9]+\.trycloudflare\.com' "$LOGS/tunnel.log" | head -1); fi
# A new hostname can take a minute to appear; asking for it earlier gets "not found" cached on the asking machine.
if command -v dig >/dev/null; then
  echo "• Waiting for the link to go live…"
  for _ in $(seq 120); do [ -n "$(dig +short @1.1.1.1 "${URL#https://}")" ] && break; sleep 1; done
fi
echo
echo "  Share this link: $URL"
echo
echo "Anyone with the link can join and see recent messages. Ctrl+C stops it. Logs: $LOGS"
wait "$CF"
