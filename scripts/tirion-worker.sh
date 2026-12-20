#!/bin/sh
# Omega subagent worker (cookbook 52): task arrives on stdin, Tirion takes --prompt.
# Task text stays one quoted argument, never shell-interpolated.
task=$(cat)
exec tirion --mode build --prompt "$task"
