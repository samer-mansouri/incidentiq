#!/usr/bin/env bash
set -euo pipefail

# Fails if local environment files or private keys are tracked or staged.
TRACKED_BAD=$(git ls-files | grep -E '(^|/)\.env(\.[^/]+)?$|\.pem$|\.key$' | grep -v '\.env\.example$' || true)
if [ -n "$TRACKED_BAD" ]; then
  echo "ERROR: Sensitive local file(s) tracked by Git:" >&2
  echo "$TRACKED_BAD" >&2
  exit 1
fi

STAGED_BAD=$(git diff --cached --name-only | grep -E '(^|/)\.env(\.[^/]+)?$|\.pem$|\.key$' | grep -v '\.env\.example$' || true)
if [ -n "$STAGED_BAD" ]; then
  echo "ERROR: Sensitive local file(s) staged for commit:" >&2
  echo "$STAGED_BAD" >&2
  exit 1
fi

echo "OK: Repository hygiene check passed."
