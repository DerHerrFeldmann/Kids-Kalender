#!/bin/sh
# Starts the real worker with a fresh local D1 database for the e2e tests.
# `exec` makes wrangler the process Playwright manages, so it is stopped
# together with the test run instead of being left behind on the port.
set -e
cd "$(dirname "$0")/../server"
STATE=../.e2e-state
rm -rf "$STATE"
./node_modules/.bin/wrangler d1 migrations apply apartogether --local --persist-to "$STATE"
exec ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port "${API_PORT:-8787}" \
  --persist-to "$STATE" --var CLIENT_ORIGINS:http://localhost:8934
