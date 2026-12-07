#!/bin/sh
# Starts the real worker with a fresh local D1 database for the e2e tests.
# `exec` makes wrangler the process Playwright manages, so it is stopped
# together with the test run instead of being left behind on the port.
# All migrations in server/migrations are applied, so new ones are picked up.
# CALENDAR_CREATE_LIMIT: every test browser creates calendars from 127.0.0.1,
# so the per-IP creation throttle (server/src/limits.js) is raised here.
set -e
cd "$(dirname "$0")/../server"
STATE=../.e2e-state
rm -rf "$STATE"
./node_modules/.bin/wrangler d1 migrations apply apartogether --local --persist-to "$STATE"
exec ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port "${API_PORT:-8787}" \
  --persist-to "$STATE" --var CLIENT_ORIGINS:http://localhost:8934 --var CALENDAR_CREATE_LIMIT:1000000
