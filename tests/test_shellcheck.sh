#!/usr/bin/env bash
# Runs shellcheck on the shell scripts that are left: install.sh and the tests.
# Not checked: files sourced by a computed name (SC1090), and variables that
# another file uses (SC2034).
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
command -v shellcheck >/dev/null || { echo "SKIP shellcheck is not on PATH"; exit 0; }
shellcheck -s bash -S warning -e SC1090,SC2034 install.sh tests/*.sh tools/*.sh && echo "PASS no warnings"
