#!/usr/bin/env bash
# Tries a shortcut the IT server must refuse: the HR agent sends a person's IT token to the IT MCP server
# itself, instead of handing the task to the IT agent. First sign in as that person in the portal and
# approve IT tickets for the HR agent.
#
#   ./try-bypass.sh [username]    maya if you leave it out
set -euo pipefail
cd "$(dirname "$0")"
docker compose exec -T hr-agent node hr-agent/try-bypass.js "${1:-maya}"
