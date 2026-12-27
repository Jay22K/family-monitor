#!/bin/sh
cd "$(dirname "$0")/server" && exec node --disable-warning=ExperimentalWarning server.js
