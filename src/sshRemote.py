"""Sent as a constant python3 -I -c program. All request data arrives on stdin."""
import json
import os
import select
import signal
import subprocess
import sys
import time


def inspect_directory(browse):
    path = os.getcwd()
    entries = []
    if browse:
        with os.scandir('.') as dirs:
            for entry in dirs:
                if not entry.name.startswith('.') and entry.is_dir(follow_symlinks=False):
                    entries.append(entry.name)
                    if len(entries) >= 2000:
                        break
    print(json.dumps(dict(path=path, entries=sorted(entries))))


def run_agent(argv, rpc, pending):
    # Keep the SSH channel open even for CLIs that read /dev/null. Disconnect or
    # Stop closes the channel, so reap the remote process group, not just ssh.
    child = subprocess.Popen(argv, start_new_session=True,
                             stdin=subprocess.PIPE if rpc else subprocess.DEVNULL,
                             env=dict(os.environ, NO_COLOR='1', FORCE_COLOR='0'))
    try:
        for sig in (signal.SIGHUP, signal.SIGTERM):
            signal.signal(sig, lambda number, frame: sys.exit(128 + number))
        # Keep watching for disconnect even if the CLI stops consuming RPC input.
        pipe = child.stdin
        if pipe:
            os.set_blocking(pipe.fileno(), False)
        while child.poll() is None:
            readable, writable, _ = select.select([0], [pipe] if pipe and pending else [], [], 0.2)
            if readable:
                block = os.read(0, 65536)
                if not block:
                    break
                if pipe:
                    pending.extend(block)
            if writable:
                # A NUL closes the JSONL RPC stream without ending the SSH channel.
                if pending[0] == 0:
                    pipe.close()
                    pipe = None
                    continue
                try:
                    size = pending.find(0)
                    written = os.write(pipe.fileno(), pending if size < 0 else pending[:size])
                    del pending[:written]
                except BrokenPipeError:
                    pipe.close()
                    pipe = None
    finally:
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                time.sleep(0.5)
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
    sys.exit(child.returncode if child.returncode >= 0 else 128 - child.returncode)


try:
    buffer = bytearray()
    while b'\n' not in buffer:
        block = os.read(0, 65536)
        if not block:
            sys.exit('SSH: missing request')
        buffer.extend(block)
    header, _, rest = buffer.partition(b'\n')
    request = json.loads(header)
    os.chdir(request['path'] or os.path.expanduser('~'))
    os.environ['PWD'] = os.getcwd()
    if request.get('master'):
        # Confirm the project is still reachable before starting the local CLI.
        print('agent-board-ready', flush=True)
        os.read(0, 1)  # EOF when the board closes this run's control connection.
    elif 'argv' in request:
        run_agent(request['argv'], request.get('rpc', False), rest)
    else:
        inspect_directory(request.get('browse', False))
except OSError as error:
    sys.exit('SSH: ' + str(error))
