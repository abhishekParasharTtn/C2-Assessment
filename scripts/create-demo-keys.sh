#!/bin/sh
# Issues one API key per team through the running compose stack and prints shell exports.
# Keys are shown ONCE and only their SHA-256 digests are stored.
#   eval "$(npm run -s keys:demo)"      # then use $SKA_HR_KEY, $SKA_FINANCE_KEY, $SKA_GENERAL_KEY
set -eu
for team in hr finance general; do
  name=$(echo "$team" | tr '[:lower:]' '[:upper:]')
  key=$(docker compose run --rm --no-deps -T app node dist/auth/cli.js create --team "$team" --name "demo $team" 2>/dev/null | tail -n 1)
  echo "export SKA_${name}_KEY=$key"
done
