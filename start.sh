#!/usr/bin/env bash
# Altus Vera LMS — build the web app and run everything as one Node process (Linux / macOS).
# For a permanent server install, see server/README.md (systemd + nginx).
set -euo pipefail
cd "$(dirname "$0")"

command -v node >/dev/null || { echo "Node.js 20 or newer is required."; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || { echo "Node.js 20 or newer is required (found $(node -v))."; exit 1; }

if [ ! -f server/.env ]; then
  echo "server/.env is missing. Copy server/.env.example to server/.env and fill it in."
  exit 1
fi

echo "[1/3] Installing packages…"
npm --prefix server ci --omit=dev
npm --prefix web ci

echo "[2/3] Building the web app…"
# Empty API URL = same origin, the API serves the built app.
VITE_API_URL= npm --prefix web run build

echo "[3/3] Starting the LMS on port ${PORT:-5100}…"
cd server
SERVE_WEB_DIST="${SERVE_WEB_DIST:-../web/dist}" exec node src/index.js
