#!/bin/sh
cd "$(dirname "$0")/cloudflare" && exec node deploy.mjs "$@"
