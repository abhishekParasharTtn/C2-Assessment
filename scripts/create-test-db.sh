#!/bin/sh
# Creates the throw-away database used by `npm test` and `npm run eval` inside the compose
# PostgreSQL container (idempotent). The tests wipe it, so it is never the application database.
set -eu
NAME="${1:-ska_test}"
case "$NAME" in
  *_test | *_eval) ;;
  *) echo "database name must end in _test or _eval" >&2; exit 1 ;;
esac
docker compose exec -T db sh -c '
  exists=$(psql -U "$POSTGRES_USER" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '"'"'"$0"'"'"'")
  if [ "$exists" = "1" ]; then echo "database $0 already exists"; else createdb -U "$POSTGRES_USER" "$0" && echo "created database $0"; fi
' "$NAME"
