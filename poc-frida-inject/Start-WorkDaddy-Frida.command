#!/usr/bin/env bash
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/Start-WorkDaddy-Frida.sh" "$@"
