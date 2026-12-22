#!/usr/bin/env bash
# Build the single-file Cloudflare Worker (worker/worker.js) from the parts.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 tools/gen_schema.py > worker/schema.gen.js
cat worker/schema.gen.js \
    src/01-tl.js \
    src/02-eitaa.js \
    src/03-bale.js \
    src/04-sync.js \
    src/05-ui.js \
    src/06-router.js \
    > worker/worker.js
echo "built worker/worker.js ($(wc -c < worker/worker.js) bytes, $(wc -l < worker/worker.js) lines)"
