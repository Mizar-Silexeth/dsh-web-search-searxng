#!/bin/bash
# Type-check with the DSH checkout's TypeScript, matching scripts/build.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
CHECKOUT="${DSH_CHECKOUT:-}"
if [ -z "$CHECKOUT" ]; then
  for candidate in "$HOME/dsh-src" "$HOME/dsh-harness" "$HOME/dsh" "$HOME/.dsh/dsh-harness"; do
    if [ -d "$candidate/packages" ]; then CHECKOUT="$candidate"; break; fi
  done
fi
if [ -z "$CHECKOUT" ] || [ ! -x "$CHECKOUT/node_modules/.bin/tsc" ]; then
  echo "typecheck: cannot locate DSH checkout tsc (set DSH_CHECKOUT)" >&2
  exit 1
fi
exec "$CHECKOUT/node_modules/.bin/tsc" -p tsconfig.json --noEmit
