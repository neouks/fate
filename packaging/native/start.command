#!/bin/sh
cd "$(dirname "$0")" || exit 1
./start.sh
status=$?
if [ "$status" -ne 0 ]; then
  printf '\nPress Enter to close...'
  read -r _
fi
exit "$status"
