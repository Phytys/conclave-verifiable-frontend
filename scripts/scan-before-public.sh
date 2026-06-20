#!/usr/bin/env bash
set -uo pipefail

SCAN_DIR="${1:-.}"
echo "Scanning: $SCAN_DIR"
echo "=============================================="

echo "--- [0] Files that will be public (review every one) ---"
find "$SCAN_DIR" -type f \
  -not -path '*/.git/*' -not -path '*/node_modules/*' | sort
echo

echo "--- [1] Forbidden files (must return nothing) ---"
find "$SCAN_DIR" -type f \
  \( -name '.env' -o -name '.env.*' -o -name '*.deploy.env' \
     -o -name '*.pem' -o -name '*.key' -o -name 'id_rsa*' \
     -o -name '*.log' -o -name 'receipt*.json' \) \
  -not -path '*/.git/*' -not -path '*/node_modules/*'
echo "(empty above = good)"
echo

FILES=$(find "$SCAN_DIR" -type f \
  -not -path '*/.git/*' -not -path '*/node_modules/*' \
  \( -name '*.js' -o -name '*.mjs' -o -name '*.ts' -o -name '*.html' \
     -o -name '*.css' -o -name '*.json' -o -name '*.md' -o -name '*.py' \))

echo "--- [2] VPS host / internal hosts (review every hit) ---"
echo "$FILES" | xargs grep -nEi \
  'conclave\.resonancehub\.app|resonancehub\.app|127\.0\.0\.1|localhost:[0-9]+|:3012|YOUR_VPS_IP_HERE|YOUR_PRIVATE_HOST_HERE' \
  2>/dev/null
echo "(public URLs may be fine; internal hosts are not)"
echo

echo "--- [3] Key / token / secret patterns (review every hit) ---"
echo "$FILES" | xargs grep -nEi \
  'cpk_[a-z0-9]|api[_-]?key|secret|token|bearer|password|passwd|private[_-]?key|BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|sk-[a-zA-Z0-9]{20}' \
  2>/dev/null
echo "(variable names are usually fine; actual values are the danger)"
echo

echo "--- [4] Long suspicious literals (skim for embedded secrets) ---"
echo "$FILES" | xargs grep -nE \
  "['\"][A-Za-z0-9+/_-]{40,}['\"]" 2>/dev/null \
  | grep -vEi 'integrity|sha256-|sha384-|\.map|sourcemap' \
  | head -80
echo "(expect false positives: hashes, docs, bundle code. Confirm each is not a live secret.)"
echo

echo "=============================================="
echo "Done. Sections 2-4 require judgment, not just empty output."
