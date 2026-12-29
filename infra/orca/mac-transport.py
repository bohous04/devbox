#!/usr/bin/python3
"""Replaces ssh_transport.py of devbox's mac-mcp-bridge: runs the Mac's MCP server over the connection mac-sync keeps open."""
import os
import pathlib
import shlex
import subprocess
import sys

from registration import load_registration

reg = load_registration(pathlib.Path(sys.argv[1]))
# stdout is the MCP stream.
if subprocess.run(['/usr/local/bin/mac-sync', '--connect'], stdin=subprocess.DEVNULL, stdout=sys.stderr).returncode:
    sys.exit(1)
launch = ['/usr/bin/env', *(f'{k}={v}' for k, v in reg.env.items()), reg.command, *reg.args]
os.execvp('ssh', ['ssh', '-T', '-o', 'BatchMode=yes', '-o', f'ControlPath={pathlib.Path.home()}/.ssh/mac.sock',
                  reg.target, 'export PATH=/opt/homebrew/bin:$PATH; exec ' + shlex.join(launch)])
