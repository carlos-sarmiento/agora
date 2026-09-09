#!/bin/sh
set -eu

kalip-init --mode 0600
exec "$@"
