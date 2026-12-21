#!/bin/sh
# Omega subagent worker (cookbook 52): task arrives on stdin, Tirion takes --prompt.
# Runs in read-only ask mode with required OS shell sandbox, fail-on-ask permission
# policy, no subagents, no network consent, and ephemeral session storage.
# Task text stays one quoted argument, never shell-interpolated.
task=$(cat)
exec tirion \
  --mode ask \
  --access manual \
  --shell-sandbox required \
  --prompt-permission-mode fail-on-ask \
  --no-subagents \
  --no-memory-auto-save \
  --ephemeral \
  --in-process \
  --prompt "$task"
