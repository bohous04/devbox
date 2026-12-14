#!/bin/sh
# Runs the agent of a Mac session in its tmux pane (listener/src/macSessions.ts). After the agent
# exits, the pane stays alive as a login shell, as agent-launch.sh does on the VPS, so the owner can
# look at what happened. An agent that exits uncleanly can leave the alt screen and mouse reporting
# on, which makes tmux send every mouse movement to the shell as text: turn both off first.
"$@"
printf '\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1049l'
exec "${SHELL:-/bin/zsh}" -l
