#!/usr/bin/env python3
"""Non-privileged command guard. The real commands are never replaced in /usr/bin."""
import fcntl
import json
import os
import stat
from pathlib import Path
import subprocess
import sys
import time
import uuid
from urllib.parse import urlsplit

STATE = Path(os.environ.get('DEVBOX_STORAGE_STATE', '/run/devd/storage-state.json'))
# Below the ~2 min tool timeout of agents, so they get a clear message instead of a kill.
CHECKOUT_WAIT_SECONDS = 90


def clone_destination(args, cwd):
    values=[]
    takes_value={'-b','--branch','-o','--origin','--depth','--filter','--reference',
                 '--reference-if-able','--separate-git-dir','--template','-c',
                 '--config','--upload-pack','-u','--server-option','-j','--jobs','--revision'}
    it=iter(args[1:])
    for arg in it:
        if arg in takes_value:
            next(it,None)
        elif arg=='--':
            values.extend(it);break
        elif not arg.startswith('-'):
            values.append(arg)
    if not values:return None
    source=values[0]
    if len(values)>1:dest=values[1]
    else:
        source=urlsplit(source).path if '://' in source else source
        dest=source.rstrip('/').rsplit('/',1)[-1]
        if '--bare' not in args:dest=dest.removesuffix('.git')
    return (Path(cwd)/dest).resolve()


def git_command(args):
    # Strip global options: e.g. git -C repo worktree add --detach path HEAD.
    a = list(args)
    while a and a[0].startswith('-'):
        flag = a.pop(0)
        if flag in ('-C', '-c', '--git-dir', '--work-tree') and a:
            a.pop(0)
    return a


def shared_prune(tool, args):
    # Inside a session the bare clone is shared with every sibling session, whose worktree
    # paths do not exist in this container: `git worktree prune` here deletes their (and their
    # agents' nested) registrations, which breaks git in them and blocks the storage sweep.
    return tool == 'git' and bool(os.environ.get('DEVD_SESSION_ID')) and git_command(args)[:2] == ['worktree', 'prune']


def expanding(tool, args):
    if tool == 'git':
        a = git_command(args)
        return bool(a and (a[0] == 'clone' or a[:2] == ['worktree', 'add']))
    if tool == 'docker':
        return bool(args and (args[0] in ('build', 'pull') or args[:2] == ['buildx', 'build'] or
                              (args[0] == 'compose' and any(a in ('build', 'pull', 'up', 'run') for a in args[1:]))))
    return False


def guard_enabled():
    # devd sets DEVBOX_STORAGE_GUARD=1 for sessions on hosts with the storage guard installed.
    # Without it (and without published state) this wrapper only passes commands through,
    # so devbox hosts that don't run the guard are never blocked.
    return os.environ.get('DEVBOX_STORAGE_GUARD') == '1' or STATE.exists()


def preflight(state, now=None):
    now = now or time.time()
    if not guard_enabled():
        return None
    if not state and os.environ.get('DEVD_SESSION_ID'):
        return 'Session storage inventory is unavailable; refresh the storage inventory before adding copies/builds.'
    # Filesystem pressure can be checked even if the inventory is stale.
    v = os.statvfs('/workspace' if Path('/workspace').exists() else '/')
    available = v.f_bavail * v.f_frsize
    if available < state.get('reserve_bytes', 100 * 2**30):
        return 'Less than the emergency reserve is available; new copies/builds are paused.'
    if state.get('blocked'):
        return state.get('reason', 'Storage budget exceeded; new copies/builds are paused.')
    if state and now - state.get('measured_at', 0) > 3 * 3600:
        return 'Storage inventory is older than 3 hours. Refresh devbox-storage-inventory before adding data.'
    return None


def checkout_slot(prefix, slots, wait):
    """Hold one of `slots` per-repository slots for a new worktree checkout. Five parallel
    13 GB checkouts saturated the host disk and devd hung on fsync for 12 minutes. The lock
    lives in the shared Git common dir, which every session of the repository mounts.
    Returns the open lock file (released when the process exits), or None outside a repo."""
    r = subprocess.run(['/usr/bin/git', *prefix, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                       capture_output=True, text=True)
    if r.returncode:
        return None  # not a repository: git itself reports that
    root = Path(r.stdout.strip()) / 'devbox-checkout-slots'
    try:
        root.mkdir(exist_ok=True)
    except OSError as e:
        print(f'devbox storage: checkout limit unavailable ({e}); continuing without it.', file=sys.stderr)
        return None
    deadline = time.time() + wait
    announced = False
    while True:
        for i in range(slots):
            # The slot dir is shared by every session of the repository (DEVBOX-182 bind-mounts it into
            # each one): never follow a link another session put there.
            try:
                # O_NONBLOCK: a FIFO planted there would otherwise block this open forever.
                fd = os.open(root / f'{i}.lock', os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644)
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    os.close(fd)
                    raise OSError(f'{root / f"{i}.lock"} is not a regular file')
                f = os.fdopen(fd, 'a')
            except OSError as e:
                print(f'devbox storage: checkout limit unavailable ({e}); continuing without it.', file=sys.stderr)
                return None
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return f
            except BlockingIOError:
                f.close()
        if time.time() >= deadline:
            raise TimeoutError
        if not announced:
            print(f'devbox storage: {slots} worktree checkouts of this repository are running; waiting for a free slot...',
                  file=sys.stderr)
            announced = True
        time.sleep(2)


def acquire_checkout(prefix, state):
    try:
        return checkout_slot(prefix, max(1, state.get('checkout_slots', 2)), CHECKOUT_WAIT_SECONDS), None
    except TimeoutError:
        # Fail with a clear message instead of outliving the caller's tool timeout (agents: ~2 min).
        return None, ('the disk is busy with other worktree checkouts of this repository; retry in a few minutes.')


def sparse_patterns(prefix):
    """Sparse-checkout patterns for new worktrees of this repository, from `devbox-sparse-checkout`
    in its shared Git dir (one non-cone pattern per line), or None. A full checkout of a large
    repository (13 GB, mostly game assets) is what saturates the host disk."""
    if os.environ.get('DEVBOX_FULL_CHECKOUT') == '1':
        return None
    r = subprocess.run(['/usr/bin/git', *prefix, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                       capture_output=True, text=True)
    if r.returncode:
        return None
    try:
        text = (Path(r.stdout.strip()) / 'devbox-sparse-checkout').read_text()
    except FileNotFoundError:
        return None
    return [l.strip() for l in text.splitlines() if l.strip() and not l.lstrip().startswith('#')] or None


def worktree_add_path(rest, base):
    """The target directory of `worktree add [options] <path> [<commit-ish>]`, or None."""
    args = iter(rest[2:])
    for a in args:
        if a == '--':
            a = next(args, None)
        elif a in ('-b', '-B', '--reason'):
            next(args, None)
            continue
        elif a.startswith('-'):
            continue
        return str((base / a).resolve()) if a else None
    return None


def sparsify(path, patterns):
    """Fill a worktree made with --no-checkout with only the files `patterns` select."""
    for cmd in (['sparse-checkout', 'set', '--no-cone', *patterns], ['read-tree', '-mu', 'HEAD']):
        if subprocess.run(['/usr/bin/git', '-C', path, *cmd]).returncode:
            print(f'devbox storage: sparse checkout of {path} failed and its files are not checked out; '
                  f'run `git -C {path} sparse-checkout disable && git -C {path} read-tree -mu HEAD` '
                  f'before anything else.', file=sys.stderr)
            return 1
    skipped = ' '.join(p[1:] for p in patterns if p.startswith('!'))
    print(f'devbox storage: {path} is a sparse checkout without {skipped} (large assets). If you need them: '
          f'`git -C {path} sparse-checkout add <path>`, or `sparse-checkout disable` for everything '
          f'(DEVBOX_FULL_CHECKOUT=1 makes the next worktree full).', file=sys.stderr)
    return 0


def event(kind, **values):
    # Each record is separate, so concurrent agents never interleave JSON writes.
    root = Path('/run/devd/storage-events')
    try:
        root.mkdir(exist_ok=True)
        record = dict(kind=kind, time=time.time(), session=os.environ.get('DEVD_SESSION_ID'),
                      cwd=os.getcwd(), **values)
        target = root / (str(uuid.uuid4()) + '.json')
        target.write_text(json.dumps(record) + '\n')
    except OSError:
        pass  # A Git command must not fail after succeeding because telemetry failed.


def scratch(args):
    if len(args) < 2 or args[0] not in ('create', 'release'):
        print('Usage: devbox-scratch create PATH [REF] | release PATH', file=sys.stderr)
        return 2
    path = Path(args[1]).resolve()
    if args[0] == 'release':
        event('release', path=str(path))
        print('Release recorded. Cleanup still requires an inactive owner and verified backup.')
        return 0
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    reason = preflight(state)
    if reason:
        print(reason, file=sys.stderr)
        return 75
    slot, busy = acquire_checkout([], state)
    if busy:
        print('devbox storage: ' + busy, file=sys.stderr)
        return 75
    # Linked worktrees share Git objects. They do not copy dependencies or build output.
    patterns = sparse_patterns([])
    r = subprocess.run(['/usr/bin/git', 'worktree', 'add', '--detach', *(['--no-checkout'] if patterns else []),
                        str(path), *(args[2:] or ['HEAD'])])
    if r.returncode == 0:
        event('created', path=str(path), purpose=os.environ.get('DEVBOX_SCRATCH_PURPOSE', 'auxiliary worktree'))
        if patterns:
            return sparsify(str(path), patterns)
    return r.returncode


def main():
    name = Path(sys.argv[0]).name
    if name == 'devbox-scratch':
        return scratch(sys.argv[1:])
    tool = name if name in ('git', 'docker') else sys.argv[1]
    args = sys.argv[1:] if name in ('git', 'docker') else sys.argv[2:]
    if shared_prune(tool, args):
        # Exit 0: agents chain prune after their own `worktree remove`, which already did the work.
        print('devbox storage: `git worktree prune` is disabled in sessions (the repository is shared with '
              'other sessions and prune would unregister their worktrees). Use `git worktree remove PATH` '
              'and `devbox-scratch release PATH`; nothing was pruned.', file=sys.stderr)
        return 0
    if expanding(tool, args):
        try:
            state = json.loads(STATE.read_text())
        except (OSError, ValueError):
            state = {}
        reason = preflight(state)
        if reason:
            print('devbox storage: ' + reason, file=sys.stderr)
            return 75
        before = set()
        prefix = []
        patterns = None
        target = None
        rest = list(args)
        if tool == 'git':
            base=Path.cwd()
            while rest and rest[0].startswith('-'):
                flag = rest.pop(0)
                prefix.append(flag)
                if flag in ('-C', '-c', '--git-dir', '--work-tree') and rest:
                    value=rest.pop(0)
                    prefix.append(value)
                    if flag=='-C':base=(base/value).resolve()
            if rest[:2] == ['worktree', 'add']:
                slot, busy = acquire_checkout(prefix, state)
                if busy:
                    print('devbox storage: ' + busy, file=sys.stderr)
                    return 75
                # --orphan has no files; --checkout asks for a full one explicitly.
                target = worktree_add_path(rest, base)
                if target and not {'--no-checkout', '--checkout', '--orphan'} & set(rest):
                    patterns = sparse_patterns(prefix)
                    if patterns:
                        args.insert(len(prefix) + 2, '--no-checkout')
            query = ['/usr/bin/git', *prefix, 'worktree', 'list', '--porcelain']
            r = subprocess.run(query, capture_output=True, text=True)
            before = {l[9:] for l in r.stdout.splitlines() if l.startswith('worktree ')}
        if tool == 'docker' and (args[0] == 'build' or args[:2] == ['buildx', 'build']):
            offset = 2 if args[0] == 'buildx' else 1
            args[offset:offset] = ['--label', 'devbox.disposable=true', '--label',
                                  'devbox.session=' + os.environ.get('DEVD_SESSION_ID', 'unknown')]
        result = subprocess.run(['/usr/bin/' + tool, *args])
        if result.returncode == 0 and tool == 'git':
            if rest and rest[0]=='clone':
                dest=clone_destination(rest,base)
                if dest and dest.is_dir():
                    event('created',path=str(dest),purpose=os.environ.get('DEVBOX_SCRATCH_PURPOSE','git clone'))
            # Do not store clone URLs/argv: they can contain credentials.
            r = subprocess.run(query,
                               capture_output=True, text=True)
            for line in r.stdout.splitlines():
                if line.startswith('worktree ') and line[9:] not in before:
                    event('created', path=line[9:], purpose=os.environ.get('DEVBOX_SCRATCH_PURPOSE', 'git worktree'))
            # From argv, not the listing: `-f` reuses a stale registration that is already listed,
            # and another session may add a worktree meanwhile.
            if patterns:
                return sparsify(target, patterns)
        return result.returncode
    os.execv('/usr/bin/' + tool, [tool, *args])


if __name__ == '__main__':
    sys.exit(main())
