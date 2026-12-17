#!/bin/sh
# Puts the sample back to how it started: the HR server, IT server, agents and log console start
# empty, with no booked leave, no tickets, no approvals and no log lines. Open browser tabs sign out
# on their next load, ending their sign-in session too. Consents live in your organization and stay.
# The IT server deletes the expired resolver agents it onboarded as it starts.
set -e
cd "$(dirname "$0")"
docker compose down --volumes --remove-orphans
docker compose up -d --build --wait
port() { docker compose port "$1" "$2" | sed 's/.*://'; }
echo
echo "Reset done."
echo "  Portal       http://localhost:$(port portal 3000)"
echo "  Log console  http://localhost:$(port log-console 3100)"
