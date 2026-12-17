#!/bin/sh
set -eu

mkdir -p "$HOME" "$LLM4AD_WORKSPACE_ROOT"
exec python /app/paper-agent/agent_bridge_server.py
