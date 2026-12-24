#!/usr/bin/env python3
"""Devbox storage accounting, lifecycle preservation and conservative retention.

Unregistered directories/volumes are never automatically deleted. All destructive
retention requires an offsite archive, full Borg integrity read and stable source.
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

GIB = 2**30
DEFAULT_CONFIG = Path('/etc/devbox-storage/config.json')
DOCKER = '/usr/bin/docker'
# Ignored paths a sweep may drop without an archive: build/tool output that is rebuilt on demand.
REGENERABLE = {'__pycache__', '.pytest_cache', 'node_modules', '.cache', '.next', '.turbo', 'dist', 'build', 'coverage'}


def run(args, timeout=300, **kw):
    p = subprocess.run([str(a) for a in args], capture_output=True, timeout=timeout, **kw)
    if p.returncode:
        raise RuntimeError(f'{Path(str(args[0])).name} {str(args[1])[:50]} failed (rc={p.returncode}): ' +
                           p.stderr.decode(errors='replace')[-800:])
    return p.stdout


def inspect_existing(ids, attempts=3):
    """`docker inspect --size` over a `docker ps` snapshot. With ~70 containers the
    call takes tens of seconds, so short-lived ones (`docker run --rm`, CI jobs)
    vanish mid-way; Docker still prints the rest and exits 1. Likewise a file deleted
    inside a running container while Docker sums its writable layer fails just that
    container (snapshotter.Usage ... no such file or directory); it is measured again.
    Only these cases are tolerated — any other error still fails the run."""
    if not ids:
        return []
    p = subprocess.run([DOCKER, 'inspect', '--size', *ids], capture_output=True, timeout=900)
    found = json.loads(p.stdout or b'[]')
    if p.returncode:
        errors = [l for l in p.stderr.decode(errors='replace').splitlines() if l.strip()]
        gone = [l for l in errors if re.match(r'(error: |Error: )?no such object: ', l, re.I)]
        raced = [l for l in errors if re.search(r'snapshotter\.Usage failed for .*: no such file or directory$', l)]
        if not errors or len(gone) + len(raced) != len(errors) or (raced and attempts <= 1):
            raise RuntimeError(f'docker inspect failed (rc={p.returncode}): ' + '\n'.join(errors)[-800:])
        if raced:
            found += inspect_existing([i for i in ids if not any(c['Id'].startswith(i) for c in found)], attempts - 1)
    return found


def running(name):
    p = subprocess.run([DOCKER, 'inspect', '-f', '{{.State.Running}}', name], capture_output=True)
    return p.returncode == 0 and p.stdout.strip() == b'true'


def atomic(path, data, mode=0o600):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, indent=2)
            f.write('\n')
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return default


def du(path):
    return int(run(['du', '-sxB1', '--', path], timeout=600).split()[0])


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def signature(path, hash_content=True):
    """No symlink following. Include ctime/inode to catch replacements during backup.
    hash_content=False keeps the regular-file content slot empty (metadata only)."""
    path = Path(path)
    out = []
    def add(p):
        s = p.lstat()
        # Device nodes, FIFOs and sockets carry no data of their own (nested Docker keeps
        # e.g. volumes/backingFsBlockDev and apt's auxfiles FIFO). Borg stores them as
        # metadata; mode+inode+rdev below still catch a replacement. Rejecting them
        # made every End of a dind session fail permanently.
        special = not (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode) or stat.S_ISLNK(s.st_mode))
        # Metadata alone misses same-size rewrites within one filesystem timestamp tick.
        # Callers either hash content or rule that out (prepare_end: stopped writers + a gap).
        content = ((digest(p) if hash_content else None) if stat.S_ISREG(s.st_mode) else os.readlink(p) if stat.S_ISLNK(s.st_mode)
                   else f'rdev:{s.st_rdev}' if special else None)
        after = p.lstat()
        if (s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)!=(after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns):
            raise RuntimeError('Source changed while calculating preservation manifest')
        out.append((str(p.relative_to(path.parent)), s.st_mode, s.st_dev, s.st_ino,
                    s.st_size, s.st_mtime_ns, s.st_ctime_ns, content))
    add(path)
    if path.is_dir() and not path.is_symlink():
        for parent, dirs, files in os.walk(path, followlinks=False):
            for name in sorted(dirs + files):
                add(Path(parent) / name)
    return sorted(out)


def worktree_admin_dirs(paths, shared):
    """Registration dirs (HEAD, index, reflog) of linked worktrees among `paths`; git worktree
    remove deletes them with the workspace. A registration outside both `paths` and `shared`
    would not be archived at all, so it denies removal. A missing one (legacy, pruned) has
    nothing left to delete; managed_sources already records that case."""
    paths = [Path(p).resolve() for p in paths]
    shared = [Path(s).resolve() for s in shared]
    within = lambda a, roots: any(a == r or r in a.parents for r in roots)
    out = []
    for p in paths:
        pointer = p / '.git'
        if not pointer.is_file():
            continue
        text = pointer.read_text().strip()
        if not text.startswith('gitdir: '):
            raise RuntimeError(f'Unreadable worktree pointer {pointer}; removal denied')
        admin = (p / text[8:].strip()).resolve()  # a relative gitdir is relative to the worktree
        if within(admin, paths) or not admin.exists():
            continue
        if not within(admin, shared):
            raise RuntimeError(f'Worktree registration {admin} is not archived; removal denied')
        out.append(admin)
    return out


def beneath(path, root):
    p, r = Path(path).resolve(), Path(root).resolve()
    return p != r and r in p.parents


def referenced(path):
    """Conservative scan of cwd/root/fds, including processes inside containers."""
    if not Path('/proc').is_dir():
        return True  # No reliable live reference inventory: never authorize removal.
    target = str(Path(path).resolve())
    source=Path(path).stat()
    identity=(source.st_dev,source.st_ino)
    directory=stat.S_ISDIR(source.st_mode)
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit() or int(proc.name) == os.getpid():
            continue
        candidates = [proc / 'cwd', proc / 'root']
        try:
            candidates += list((proc / 'fd').iterdir())
        except (FileNotFoundError, ProcessLookupError):  # process exited mid-scan
            continue
        except PermissionError:
            return True
        for f in candidates:
            try:
                v = os.readlink(f).removesuffix(' (deleted)')
                if v == target or v.startswith(target + '/'):
                    return True
                # readlink uses the process namespace: /workspace/foo can be the
                # SAME file as /srv/dev/_sessions/owner/foo. Compare inode/device,
                # then walk parents through that process's magic procfs root.
                fs=f.stat()
                if (fs.st_dev,fs.st_ino)==identity:
                    return True
                if directory and fs.st_dev==source.st_dev and v.startswith('/'):
                    p=Path(v)
                    for parent in (p,*p.parents):
                        try:
                            s=(proc/'root'/str(parent).lstrip('/')).stat()
                            if (s.st_dev,s.st_ino)==identity:return True
                        except FileNotFoundError:
                            continue
            except (FileNotFoundError, ProcessLookupError):
                pass
            except PermissionError:
                return True
    return False


def stat_or_none(p):
    # Paths live in directories shared with running containers: a file may vanish between listing and stat.
    try:
        return Path(p).stat()
    except FileNotFoundError:
        return None


def held_files(paths):
    """Batch regular-file reference check: one procfs walk for the whole batch."""
    paths=[Path(p) for p in paths]
    stats={p:stat_or_none(p) for p in paths}
    identities={(s.st_dev,s.st_ino):p for p,s in stats.items() if s}
    held=set()
    if not Path('/proc').is_dir():return set(paths)
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit() or int(proc.name)==os.getpid():continue
        try:
            links=[proc/'cwd',proc/'root',*list((proc/'fd').iterdir())]
            for f in links:
                try:
                    s=f.stat()
                    p=identities.get((s.st_dev,s.st_ino))
                    if p:held.add(p)
                except (FileNotFoundError,ProcessLookupError):pass
        except (FileNotFoundError,ProcessLookupError):pass
        except PermissionError:return set(paths)
    return held


def lost_registration(workspace):
    """True when the workspace's `.git` file points at a registration that no longer exists."""
    try:
        text=(Path(workspace)/'.git').read_text()
    except (IsADirectoryError,FileNotFoundError):
        return False
    return text.startswith('gitdir: ') and not Path(text[8:].strip()).is_dir()


class Guard:
    def __init__(self, cfg):
        self.c = cfg
        self.root = Path(cfg['root'])
        self.state = Path(cfg['state_dir'])
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)

    def audit(self, action, **values):
        with (self.state / 'actions.jsonl').open('a') as f:
            f.write(json.dumps(dict(time=time.time(), action=action, **values)) + '\n')

    def borg_env(self):
        env = dict(os.environ)
        # Never put passphrases in argv, logs or persisted JSON.
        import shlex
        env.update(BORG_PASSCOMMAND='cat ' + shlex.quote(self.c['borg_passfile']),
                   BORG_RSH='ssh -i ' + shlex.quote(self.c['borg_key']) +
                   ' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15'
                   # A stalled connection would otherwise hang borg until the unit's 4 h timeout.
                   ' -o ServerAliveInterval=30 -o ServerAliveCountMax=4',
                   BORG_REMOTE_PATH='borg-1.4', BORG_RELOCATED_REPO_ACCESS_IS_OK='no',
                   BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK='no')
        return env

    def borg(self, args, timeout=7200, allow_warning=False):
        if not allow_warning:
            return run(['borg', '--lock-wait', '30', *args], timeout=timeout, env=self.borg_env())
        p = subprocess.run(['borg', '--lock-wait', '30', *args], capture_output=True, timeout=timeout, env=self.borg_env())
        if p.returncode not in (0, 1):
            raise RuntimeError(f'borg {args[0]} failed (rc={p.returncode}): ' + p.stderr.decode(errors='replace')[-800:])
        return p.stdout

    def archive(self, paths, kind, shared=(), require_stable=True, verify_only=None, hash_content=True,
                registrations=None):
        """`shared` = Git common store of a repo other live sessions keep writing to
        (new objects, refs, their worktrees/*). It is archived, but not required to
        be stable: removal never deletes it, and requiring it would deny every End
        while any sibling session commits. Only `paths` authorize deletion.
        `verify_only` limits the full read-back to these archived paths (what the caller
        deletes); None reads back the whole archive. hash_content=False: see prepare_end.
        `registrations` (batch mode) = {path: its worktree registration dir}, deleted with that
        path; archived with `shared` and listing-checked for it."""
        paths = [Path(p).resolve() for p in paths]
        registrations = {Path(k).resolve(): Path(v).resolve() for k, v in (registrations or {}).items()}
        covered = lambda a, roots: any(a == r or r in a.parents for r in roots)
        shared = [Path(p).resolve() for p in shared if Path(p).resolve() not in paths]
        shared += [a for a in dict.fromkeys(registrations.values()) if not covered(a, paths + shared)]
        if not paths or any(p == Path('/') for p in paths + shared):
            raise RuntimeError('Unsafe archive path')
        name = 'storage-guard-' + kind + '-' + time.strftime('%Y%m%dT%H%M%S') + '-' + uuid.uuid4().hex[:8]
        dest = self.c['borg_repo'] + '::' + name
        sign = lambda p: signature(p, hash_content)
        if require_stable:
            before = {str(p): sign(p) for p in paths}
        else:
            # Batch mode: a path busy while hashing is left out of `before`, so the caller keeps it.
            before = {}
            for p in paths:
                try:
                    before[str(p)] = sign(p)
                except (RuntimeError, OSError):
                    pass
            # A registration is signed once, metadata only, and fails every root pointing at it
            # (a copied worktree shares its registration). One inside its own root is already
            # covered by that root's signature. Registrations are not signed again after the
            # archive: the listing proves the archive holds them as they were before it, the
            # worktree is released and unreferenced, and the window to removal is short; a
            # changed registration would at worst lose what changed in that window.
            reg_expect, reg_owner, unsigned = {}, {}, set()
            for root, admin in registrations.items():
                if str(root) not in before or admin == root or root in admin.parents:
                    continue
                try:
                    if str(admin) not in reg_expect:
                        reg_expect[str(admin)] = signature(admin, hash_content=False)
                    reg_owner.setdefault(str(admin), set()).add(str(root))
                except (RuntimeError, OSError):
                    unsigned.add(str(root))
        # What the listing check below must find, by type and size: the deleted paths, plus any
        # verify_only path outside them (a worktree registration inside the shared store).
        expect = {**before, **{str(Path(v).resolve()): signature(v, hash_content=False)
                               for v in verify_only or () if str(Path(v).resolve()) not in before}}
        if not hash_content:
            # Without content hashes a write must land in a later timestamp tick than the
            # `before` stat to be seen; borg reading only after this gap guarantees that.
            time.sleep(1.1)
        # Exit code 1 is also a failure here: changing files cannot authorize deletion.
        # With shared sources rc=1 is accepted: changes to owned paths are caught by the
        # signature below, and an owned file borg could not read by the listing check.
        create = ['create', '--compression', 'zstd,3', dest, *map(str, paths + shared)]
        self.borg(create, allow_warning=True) if shared or not require_stable else self.borg(create)
        # pp: is a literal path prefix; one that matches nothing makes borg exit 1, which fails here.
        check = [] if verify_only is None else ['pp:' + str(Path(p).resolve()).lstrip('/') for p in verify_only]
        self.borg(['extract', '--dry-run', dest, *check])
        if not require_stable:
            # Same hole in a sweep batch (rc=1 is accepted there too): a root with a file borg
            # left out is dropped from `before`, so the caller keeps it like a busy one.
            failed = set(unsigned)
            listed = ['pp:' + str(p).lstrip('/') for p in paths + [Path(a) for a in reg_expect]]
            self.require_listed(dest, {**before, **reg_expect}, listed, failed, reg_owner)
            for root in failed:
                before.pop(root, None)
            if failed:
                self.audit('archive-incomplete', archive=name, paths=sorted(failed))
        elif verify_only is not None or not hash_content:
            # create accepts rc=1 when shared sources are included; a per-file read error (EIO)
            # on an owned file is also only a warning, and borg then leaves the file out. The
            # read-back above only reads what is in the archive, and metadata signatures do not
            # read content, so a missing item has to be caught here.
            self.require_listed(dest, expect, check or ['pp:' + str(p).lstrip('/') for p in paths])
        # require_stable=False: the caller re-checks every path against `before` itself and
        # deletes only the unchanged ones (a batch must not fail on one busy worktree).
        if require_stable and before != {str(p): sign(p) for p in paths}:
            raise RuntimeError('Source changed during backup; deletion denied')
        self.audit('archive-verified', archive=name, paths=list(before), shared=list(map(str, shared)))
        return name, before

    def borg_lines(self, args):
        """Stream borg's stdout line by line (a listing of ~0.5M items held at once took >1 GiB)."""
        with tempfile.TemporaryFile() as err:
            p = subprocess.Popen(['borg', '--lock-wait', '30', *args], stdout=subprocess.PIPE, stderr=err, env=self.borg_env())
            try:
                yield from p.stdout
                rc = p.wait(timeout=600)
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()
                p.stdout.close()
            if rc:
                err.seek(0)
                raise RuntimeError(f'borg {args[0]} failed (rc={rc}): ' + err.read().decode(errors='replace')[-800:])

    def require_listed(self, dest, expect, patterns, failed=None, owner=None):
        """Every expected item must be in the archive listing with its type and, for a regular
        file, its size. borg prints paths through remove_surrogates (an undecodable byte becomes
        '?'), so expected paths are mapped the same way. With a `failed` set (a sweep batch) a
        root whose items do not match is added to it instead of failing the whole archive;
        `owner` maps an expect key to the roots it fails (a registration to every worktree that
        points at it). The same file reached from two keys counts for the roots of both."""
        as_borg = lambda path: path.encode('utf-8', 'replace').decode('utf-8')
        def bad(roots, message):
            if failed is None:
                raise RuntimeError(message + '; deletion denied')
            failed.update(roots)
        pending = {}  # listed path -> [kind, size, roots, raw path]
        for key, sig in expect.items():
            roots = set((owner or {}).get(key, {key}))
            for rel, mode, _dev, _ino, size, *_ in sig:
                kind = stat.filemode(mode)[0]
                if kind == 's':
                    continue  # borg skips sockets; they hold no data
                raw = str(Path(key).parent / rel).lstrip('/')
                path = as_borg(raw)
                seen = pending.get(path)
                if seen is None:
                    pending[path] = [kind, size, roots, raw]
                    continue
                if seen[3] != raw:
                    bad(seen[2] | roots, f'{raw!r}: two names differ only in non-UTF-8 bytes, so the archive '
                                         'listing cannot tell them apart')
                elif seen[:2] != [kind, size]:
                    bad(seen[2] | roots, f'{raw!r} changed between its two signatures')
                seen[2] = seen[2] | roots
        sizes = {}  # path -> size of verified regular files, for hardlinks listed after them
        for line in self.borg_lines(['list', '--json-lines', dest, *patterns]):
            it = json.loads(line)
            want = pending.pop(it['path'], None)
            if want is None:
                continue
            kind, size, roots, _raw = want
            if kind == '-' and it['mode'].startswith('h'):
                # A hardlink after the first is listed with mode h... and size 0; its data is the source's.
                listed = sizes.get(it['source'])
            else:
                listed = it['size']
            if it['type'] != kind or not it['healthy'] or (kind == '-' and listed != size):
                bad(roots, f"{it['path']} differs in the archive (type/size/health)")
            elif kind == '-':
                sizes[it['path']] = size
        for path, (_kind, _size, roots, _raw) in pending.items():
            bad(roots, f'{path} and {len(pending) - 1} more are missing from the archive')

    def notify(self, key, message, title='Devbox: místo na disku'):
        if not self.c.get('notify_enabled', True):
            self.audit('notification-suppressed',key=key)
            return
        f = self.state / 'notifications.json'
        previous = read(f, {})
        if time.time() - previous.get(key, 0) < self.c['notify_cooldown_seconds']:
            return
        body = json.dumps({'title': title, 'message': message}).encode()
        req = urllib.request.Request(self.c['notify_url'], data=body, headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                if r.status not in (200, 204):
                    raise RuntimeError('Notification rejected')
            previous[key] = time.time()
            atomic(f, previous)
        except Exception as e:
            self.audit('notification-failed', reason=str(e))

    def disk(self):
        s = os.statvfs(self.root)
        used = (s.f_blocks - s.f_bfree) * s.f_frsize
        avail = s.f_bavail * s.f_frsize
        percent = 100 * used / (used + avail)
        return dict(time=time.time(), used_bytes=used, available_bytes=avail, percent=round(percent, 2))

    def sample(self):
        current = self.disk()
        history_file = self.state / 'disk-history.json'
        hist = read(history_file, [])
        baseline = min((h for h in hist if h['time'] >= time.time() - 86400),
                       key=lambda h: h['time'], default=current)
        current['growth_bytes_24h'] = current['used_bytes'] - baseline['used_bytes']
        current['growth_window_seconds'] = current['time'] - baseline['time']
        atomic(history_file, [h for h in hist if h['time'] > time.time() - 8 * 86400] + [current])
        atomic(self.state / 'disk.json', current)
        inventory = read(self.state / 'inventory.json', {})
        top = sorted(inventory.get('sessions', []), key=lambda x:x['bytes'], reverse=True)[:3]
        attribution = '; největší sessions: ' + ', '.join(f"{r['name']} {r['bytes']/GIB:.1f} GiB" for r in top) if top else ''
        alerts = []
        if current['percent'] >= self.c['disk_warn_percent'] or current['available_bytes'] < self.c['reserve_gib'] * GIB:
            alerts.append(f"Disk {current['percent']:.1f} %, volno {current['available_bytes']/GIB:.1f} GiB" + attribution)
        if current['growth_bytes_24h'] >= self.c['daily_growth_gib'] * GIB:
            alerts.append(f"Nárůst {current['growth_bytes_24h']/GIB:.1f} GiB za posledních {current['growth_window_seconds']/3600:.1f} h" + attribution)
        for message in alerts:
            self.notify('disk' if message.startswith('Disk') else 'growth', message)
        if current['percent'] >= self.c['disk_warn_percent'] or current['available_bytes'] < self.c['reserve_gib'] * GIB:
            self.start_sweep()
        self.publish(inventory.get('sessions', []), current)
        return current

    def start_sweep(self):
        # The daily timer alone let agents fill hundreds of GiB between runs. Under pressure
        # start the same maintenance unit now (a no-op while it still runs), at most hourly.
        f=self.state/'sweep-trigger.json'
        if time.time()-read(f,{}).get('time',0)<3600:
            return
        r=subprocess.run(['systemctl','start','--no-block','devbox-storage-maintenance.service'],capture_output=True)
        if r.returncode:
            # No cooldown marker: the next 5-minute sample retries.
            self.audit('sweep-start-failed',error=r.stderr.decode(errors='replace')[-300:])
            return
        atomic(f,dict(time=time.time()))
        self.audit('sweep-started-on-pressure')

    def publish(self, sessions, disk):
        for row in sessions:
            control = row.get('control')
            if not control or not beneath(control, '/var/lib/devd'):
                continue
            global_block = disk['percent'] >= self.c['disk_block_percent'] or disk['available_bytes'] < self.c['reserve_gib'] * GIB
            limits=self.c.get('session_limits',{}).get(row['name'],{})
            block_gib=limits.get('block_gib',self.c['session_block_gib'])
            blocked = global_block or row['bytes'] >= block_gib * GIB
            value = dict(measured_at=row['measured_at'], blocked=blocked,
                         reason=('Global disk emergency threshold reached.' if global_block else
                                 f'Session storage budget exceeded ({block_gib} GiB; workspace + writable layer + nested Docker).' if blocked else 'Within current storage budget.'),
                         budget_gib=block_gib,
                         reserve_bytes=self.c['reserve_gib'] * GIB, bytes=row['bytes'],
                         checkout_slots=self.c.get('checkout_slots', 2))
            atomic(Path(control) / 'storage-state.json', value, 0o644)

    def inventory(self, measure_known=True):
        ids = run([DOCKER, 'ps', '-aq']).decode().split()
        containers = inspect_existing(ids)
        old = read(self.state / 'inventory.json', {})
        rows = []
        kept = False
        for c in containers:
            name = c['Name'].lstrip('/')
            if not name.startswith('dev-'):
                continue
            mounts = {m['Destination']:m for m in c['Mounts']}
            workspace = mounts.get('/workspace', {}).get('Source')
            control = mounts.get('/run/devd', {}).get('Source')
            paths = [workspace] if workspace else []
            dind = next((d for d in containers if d['Name'] == '/dind-' + name), None)
            if dind:
                paths += [m['Source'] for m in dind['Mounts'] if m['Destination'] == '/var/lib/docker']
            prev = next((r for r in old.get('sessions', []) if r['name'] == name), None)
            # Sizes belong to the container they were measured for: a new one under the same
            # name (a deleted session's name reused) is measured, not handed the old size.
            known = prev['parts'] if not measure_known and prev and prev.get('id') == c['Id'] else {}
            parts = {'writable_layer': c.get('SizeRw', 0)}
            for p in set(paths):
                if Path(p).exists():
                    parts[p] = known[p] if p in known else du(p)
            # A reused size keeps its age: clients stop trusting one the hourly run did not refresh.
            reused = any(p in known for p in paths)
            kept = kept or reused
            row = dict(name=name, id=c['Id'], running=c['State']['Running'], workspace=workspace,
                       control=control, bytes=sum(parts.values()), parts=parts,
                       measured_at=prev['measured_at'] if reused else time.time())
            row['growth_since_last_bytes'] = row['bytes'] - prev['bytes'] if prev else 0
            rows.append(row)
            try:
                self.install_client(c, row)
            except RuntimeError:
                # A container can stop/disappear while the inventory traverses
                # another session. This expected race must not discard all rows.
                if running(name):
                    raise
                row['running']=False
                self.audit('session-stopped-during-inventory',name=name)
            if row['running'] and workspace and lost_registration(workspace):
                # Git in the session says "not a git repository" until someone rebuilds it; wlon-3
                # stayed broken for a day unnoticed (18 Nov 2026). The audit time bounds the cause.
                row['git_registration_lost']=True
                self.audit('session-git-registration-missing',name=name,workspace=workspace)
                self.notify('git-registration-'+name,f'{name}: chybí registrace worktree ve sdíleném repu, git v session nefunguje. '
                            'Soubory jsou na místě; opraví ji nové otevření session v devd.',title='Devbox: git v session')
            limits=self.c.get('session_limits',{}).get(name,{})
            warn=limits.get('warn_gib',self.c['session_warn_gib'])
            block=limits.get('block_gib',self.c['session_block_gib'])
            crossed=prev and prev['bytes']<warn*GIB<=row['bytes']
            grew=prev and row['bytes']-prev['bytes']>=10*GIB
            if row['bytes']>=warn*GIB and (crossed or grew):
                self.notify('session-' + name, f"{name}: {row['bytes']/GIB:.1f} GiB. Uložená data přibývají; běžící práce pokračuje. Ochranná mez pro další kopie/buildy je {block} GiB.")
        # `time` vouches for every size in the file (host-docker's gate, the sweep), so a run
        # that kept sizes keeps the time of the full run they come from.
        data = dict(time=old['time'] if kept else time.time(), sessions=rows)
        atomic(self.state / 'inventory.json', data)
        atomic(self.state / 'containers.json', [{k:c[k] for k in ('Id','Name','Mounts','State')} for c in containers])
        self.collect_events(rows)
        self.discover(rows)
        self.publish(rows, self.disk())
        self.audit('inventory', session_count=len(rows))
        return data

    def inventory_new(self):
        """Inventory after a container start or stop. Measuring every session again from here put
        21 du runs over ~5 GB checkouts (4.5-6 min) on the disk exactly while a new session was
        being checked out, and devd waited minutes for docker and git (5 Dec 2026). Sizes the
        hourly inventory already has are kept; only a session or path without one is measured."""
        return self.inventory(measure_known=False)

    def install_client(self, c, row):
        if not c['State']['Running']:
            return
        client = Path(__file__).resolve().with_name('client.py')
        # Compare content: don't touch files repeatedly or overwrite custom wrappers.
        sha = hashlib.sha256(client.read_bytes()).hexdigest()
        check = subprocess.run([DOCKER,'exec','-u','0',row['name'],'sha256sum','/usr/local/lib/devbox-storage/client.py'], capture_output=True)
        if not check.stdout.decode().startswith(sha):
            run([DOCKER,'exec','-u','0',row['name'],'mkdir','-p','/usr/local/lib/devbox-storage'])
            run([DOCKER,'cp',str(client),row['name']+':/usr/local/lib/devbox-storage/client.py'])
            run([DOCKER,'exec','-u','0',row['name'],'chmod','755','/usr/local/lib/devbox-storage/client.py'])
            for tool in ('git','docker','devbox-scratch'):
                # -s without -f: an unrelated existing wrapper is never overwritten.
                r = subprocess.run([DOCKER,'exec','-u','0',row['name'],'ln','-s','/usr/local/lib/devbox-storage/client.py','/usr/local/bin/'+tool], capture_output=True)
                if r.returncode:
                    self.audit('client-link-existing', session=row['name'], tool=tool)
            # Reuse the existing shared profile mount; no new mount/restart needed.
            cache=Path('/var/lib/docker/volumes/claude-home/_data/.cache/npm')
            cache.mkdir(parents=True,exist_ok=True)
            os.chown(cache,1000,1000)
            os.chown(cache.parent,1000,1000)
            # npm writes its own config without exposing any credentials in output.
            r=subprocess.run([DOCKER,'exec','-u','1000',row['name'],'/usr/bin/npm',
                              'config','set','cache','/home/dev/.claude/.cache/npm','--location=user'],capture_output=True)
            if r.returncode:
                self.audit('shared-cache-config-failed',session=row['name'])
        # Limit existing processes and their children without restarting any session.
        proc = subprocess.run([DOCKER,'top',row['name'],'-eo','pid'],capture_output=True)
        for pid in proc.stdout.decode().splitlines()[1:]:
            if pid.strip().isdigit():
                subprocess.run(['prlimit','--pid',pid.strip(),'--core=0:0'],capture_output=True)

    def collect_events(self, rows):
        registry = read(self.state / 'registry.json', {})
        for r in rows:
            if not r.get('control'):
                continue
            root = Path(r['control']) / 'storage-events'
            if not beneath(root, '/var/lib/devd') or root.is_symlink():
                continue
            done = []
            for p in list(root.glob('*.json'))[:10000]:
                try:
                    # Unusable records are dropped, not skipped: left in place they would fill
                    # the 10000-file window forever and starve new events.
                    if p.is_symlink() or p.stat().st_size > 16384:
                        p.unlink(missing_ok=True)
                        continue
                    try:
                        e = read(p)
                    except ValueError:
                        e = None
                    if not isinstance(e, dict) or e.get('session') != r['name'] or not isinstance(e.get('path'), str) \
                            or not isinstance(e.get('time'), (int, float)) or not isinstance(e.get('kind'), str):
                        p.unlink(missing_ok=True)
                        continue
                    # Records contain data, never executable shell commands.
                    key = r['name'] + ':' + e['path']
                    original=e['path']
                    host_path=original
                    if r.get('workspace') and (original=='/workspace' or original.startswith('/workspace/')):
                        host_path=str(Path(r['workspace'])/original.removeprefix('/workspace').lstrip('/'))
                    key=r['name']+':'+host_path
                    entry = registry.setdefault(key, dict(session=r['name'], path=host_path, container_path=original, first_seen=e['time']))
                    entry.update(last_seen=e['time'], kind=e['kind'])
                    if e['kind']=='created':
                        # Same path created again after a release: new work, not the released copy.
                        # Event files are read in random order, so compare their timestamps.
                        entry['created_at']=max(entry.get('created_at',0),e['time'])
                        if entry.get('released_at',0)<=e['time']:
                            entry.pop('released_at',None);entry.pop('removed_at',None);entry.pop('archive',None)
                            entry.pop('auto_released',None)
                        entry['created_by_guard']=True
                        entry['purpose']=str(e.get('purpose','auxiliary worktree'))[:300]
                    if e['kind'] == 'release' and e['time'] >= entry.get('created_at', 0):
                        entry['released_at'] = e['time']
                        entry.pop('auto_released', None)
                    done.append(p)
                except (OSError, ValueError, KeyError):
                    continue
            if done:
                # One registry write per session batch; events are removed only after it is durable.
                atomic(self.state / 'registry.json', registry)
                for p in done:
                    p.unlink(missing_ok=True)

    def discover(self, rows):
        registry=read(self.state/'registry.json',{})
        owners={r['workspace']:r['name'] for r in rows if r.get('workspace')}
        bases=[]
        sessions=self.root/'_sessions'
        if sessions.exists():
            for p in sessions.iterdir():
                if p.is_dir() and not p.is_symlink():
                    # `<worktree>.git` = that session's own bare clone (DEVBOX-182), owned with its worktree.
                    if str(p) not in owners and not (p.name.endswith('.git') and str(p)[:-len('.git')] in owners):
                        key='unassigned:'+str(p)
                        registry.setdefault(key,dict(session=None,path=str(p),first_seen=time.time(),
                                                     kind='orphan-primary-review',purpose='No local container owner; check native/remote history before removal'))
                    for rel in ('.worktrees','.claude/worktrees','.tmp'):
                        if (p/rel).is_dir():bases.append((p/rel,owners.get(str(p))))
        # Agent worktrees inside bare clones, e.g. ["games/*/.claude/worktrees"] (config).
        for pattern in self.c.get('bare_repo_worktree_globs',[]):
            for p in self.root.glob(pattern):
                bases.append((p,None))
        for base,owner in bases:
            for p in base.iterdir():
                if p.is_symlink() or not p.is_dir():continue
                key=(owner or 'unassigned')+':'+str(p)
                registry.setdefault(key,dict(session=owner,path=str(p),first_seen=time.time(),
                                             kind='discovered-review',purpose='Existing auxiliary data; not authorized for automatic removal'))
        atomic(self.state/'registry.json',registry)

    def managed_paths(self, c):
        owned, shared = self.managed_sources(c)
        return owned + shared

    def retained_workspace(self, c):
        """Only omit a bind mount that native Remote end explicitly retains on disk.
        Any unreadable, untrusted or inconsistent registry falls back to full backup.
        Docker rm cannot delete a bind source; SessionManager uses the same trusted
        route to retain this exact directory, including dirty/untracked files.
        """
        registry = Path(self.c.get('remote_registry', '/etc/codex-devbox/routes.json'))
        try:
            st = registry.lstat()
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != self.c.get('remote_registry_uid', 0)
                    or st.st_mode & 0o022 or st.st_size > 16 * 1024 * 1024):
                return None
            routes = read(registry)['routes']
            name = c['Name'].lstrip('/')
            matches = [r for r in routes if r.get('container') == name]
            if len(matches) != 1:
                return None
            r = matches[0]; d = r.get('restore', {})
            if (r.get('restore_error') or not isinstance(r.get('thread_ids'), list) or not r['thread_ids']
                    or any(not isinstance(t, str) or not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', t) for t in r['thread_ids'])
                    or r.get('environment_id') != 'devbox_' + name or d.get('solo') != 0):
                return None
            if any(not isinstance(d.get(k), str) or not re.fullmatch(r'[A-Za-z0-9_.-]+', d[k])
                   or d[k] in ('.', '..') for k in ('folder', 'project', 'repo')):
                return None
            base = 'dev-' + d['project'] + '-' + d['repo']
            if name != base and not re.fullmatch(re.escape(base) + r'-(?:[2-9]|[1-9][0-9]+)', name):
                return None
            expected = self.root / '_sessions' / name
            if (r.get('cwd') != str(expected) or d.get('worktree') != str(expected)
                    or not expected.is_dir() or expected.resolve() != expected):
                return None
            parts = (d['folder'], d['repo']) if d['folder'] == d['project'] else (d['folder'], d['project'], d['repo'])
            if d.get('bare') != str(self.root.joinpath(*parts)) + '.git' or not d.get('branch'):
                return None
            mounts = [m for m in c['Mounts'] if m['Destination'] == '/workspace']
            return expected if len(mounts) == 1 and Path(mounts[0]['Source']).resolve() == expected else None
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def managed_sources(self, c):
        """(owned, shared): data removed with the session vs. the Git common store."""
        paths = []
        retained = self.retained_workspace(c)
        for m in c['Mounts']:
            src = Path(m['Source'])
            if m['Destination'] == '/workspace' and beneath(src, self.root) and src.resolve() != retained:
                paths.append(src)
        extra = self.root / '_claude-projects' / c['Name'].lstrip('/')
        if extra.exists():
            paths.append(extra)
        # Git worktrees contain pointers, not their object database. Preserve it too.
        commons=set()
        for m in c['Mounts']:
            src=Path(m['Source'])
            if retained is None and beneath(src,self.root) and src.name.endswith('.git'):
                commons.add(src.resolve())
        for src in list(paths):
            if (src / '.git').exists():
                try:
                    common = Path(run(['/usr/bin/git','-c','safe.directory=*','-C',src,'rev-parse','--path-format=absolute','--git-common-dir']).decode().strip())
                except RuntimeError:
                    # Legacy workspaces can already have a missing registration.
                    # Never guess HEAD/index or rewrite their files. Preserve all
                    # available raw Git objects/refs from the exact mounted common
                    # store, alongside the complete workspace, before explicit End.
                    pointer=src/'.git'
                    text=pointer.read_text().strip() if pointer.is_file() else ''
                    target=Path(text[8:]).resolve() if text.startswith('gitdir: ') else None
                    known=next((p for p in commons if target and target.parent==p/'worktrees'),None)
                    if known is None:raise
                    self.audit('legacy-git-registration-preserved',workspace=str(src),common=str(known))
                    continue
                if not beneath(common, self.root):
                    raise RuntimeError('Git common directory outside managed root; deletion blocked')
                if not any(p in common.parents for p in paths):
                    commons.add(common)
        shared = []
        for common in commons:
            shared.extend(self.git_storage(common))
        return paths, list(dict.fromkeys(shared))

    def git_storage(self, common):
        # A bare repo can also contain .claude/worktrees. Archive its Git data,
        # not other agents' multi-GiB auxiliary working directories.
        names=('objects','refs','logs','info','hooks','branches','worktrees','rr-cache',
               'HEAD','config','packed-refs','shallow','description')
        out=[common/n for n in names if (common/n).exists()]
        seen=set()
        def alternates(objects):
            objects=objects.resolve()
            if objects in seen:return
            seen.add(objects)
            f=objects/'info'/'alternates'
            if f.exists():
                for line in f.read_text().splitlines():
                    alternate=(objects/line).resolve()
                    if not beneath(alternate,self.root) or not alternate.is_dir():
                        raise RuntimeError('Unknown Git alternate object store; removal denied')
                    out.append(alternate)
                    alternates(alternate)
        if (common/'objects').is_dir():alternates(common/'objects')
        return list(dict.fromkeys(out))

    def prepare_end(self, name):
        if not name.startswith('dev-') or '/' in name:
            raise RuntimeError('Only named devbox session containers can be prepared')
        raw = subprocess.run([DOCKER,'inspect',name],capture_output=True)
        if raw.returncode:
            raise RuntimeError('Cannot inspect target; removal denied')
        c = json.loads(raw.stdout)[0]
        destfile = self.state / 'prepared' / (c['Id'] + '.json')
        if destfile.exists() and self.end_ready(c):
            # Fresh full check: the Docker wrapper may trust it briefly (end_ready fresh=).
            result = read(destfile)
            result['checked_at'] = time.time()
            atomic(destfile, result)
            return result
        destfile.unlink(missing_ok=True)
        # This command only runs following an explicit rm/end request.
        # Stop both writers before preserving the layer and nested databases.
        run([DOCKER,'stop','--time','30',name],timeout=90)
        side = subprocess.run([DOCKER,'inspect','dind-'+name],capture_output=True)
        if side.returncode and not re.search(r'no such (object|container)', side.stderr.decode(errors='replace'), re.I):
            # Only a sidecar that does not exist may be skipped; an unanswered inspect could hide
            # a running nested daemon and its volume.
            raise RuntimeError('Cannot inspect dind-'+name+'; removal denied: '+side.stderr.decode(errors='replace')[-300:])
        sidecar = json.loads(side.stdout)[0] if side.returncode == 0 else None
        if sidecar:
            run([DOCKER,'stop','--time','30','dind-'+name],timeout=90)
        writers = [name] + (['dind-'+name] if sidecar else [])
        started = self.stopped(writers)
        paths, shared = self.managed_sources(c)
        if sidecar:
            paths += [Path(m['Source']) for m in sidecar['Mounts'] if m['Destination'] == '/var/lib/docker']
        # Read back only what End deletes: the owned data and the workspace's worktree registration
        # (git worktree remove). The shared Git store stays on disk; re-downloading it (28 GiB for
        # the largest repo) on every End proved nothing about the deleted data.
        check = paths + worktree_admin_dirs(paths, shared)
        # Metadata signatures (inode/size/mtime/ctime, no content hash). Owner decision 2026-11-23:
        # hashing every file twice cost ~17 min for a 37 GiB workspace. What makes it sound is ctime:
        # borg reads each file >1 tick after its `before` stat (archive sleeps), so any write after
        # borg's read, by whoever (another container can mount the workspace via the host Docker
        # socket), sets a newer ctime than recorded, and ctime cannot be set from userspace.
        # Stopping the session's own writers (checked below: same StartedAt) keeps such writes
        # from failing the End, it is not what detects them. An owned file borg could not read is
        # caught by archive()'s listing check.
        # Not read back any more: the shared object store. Content that is only staged (the
        # index differs from the working tree) lives as blobs there and, after git worktree
        # remove, is referenced only by the archived index of the registration.
        path_archive, source_signatures = (self.archive(paths, 'end-data', shared, verify_only=check, hash_content=False)
                                           if paths else (None, {}))
        # Export streams directly to encrypted offsite Borg, never to the local disk.
        name_archive = 'storage-guard-end-rootfs-' + time.strftime('%Y%m%dT%H%M%S') + '-' + c['Id'][:12]
        dest = self.c['borg_repo'] + '::' + name_archive
        with tempfile.TemporaryFile() as err:
            export = subprocess.Popen([DOCKER,'export',name],stdout=subprocess.PIPE,stderr=err)
            try:
                p = subprocess.run(['borg','--lock-wait','30','create','--compression','zstd,3',
                                    '--stdin-name','rootfs.tar',dest,'-'],stdin=export.stdout,
                                   capture_output=True,env=self.borg_env(),timeout=7200)
                export.stdout.close()
                rc = export.wait(timeout=60)
                if p.returncode or rc:
                    raise RuntimeError('Rootfs export/archive failed; session remains stopped and preserved')
            finally:
                if export.poll() is None:
                    export.kill()
                    export.wait()
        # One read-back: extract --stdout authenticates every chunk (what a separate --dry-run
        # did, at the cost of downloading the whole rootfs again) and tar checks the decoding.
        with tempfile.TemporaryFile() as err:
            extract = subprocess.Popen(['borg','--lock-wait','30','extract','--stdout',dest,'rootfs.tar'],
                                       stdout=subprocess.PIPE,stderr=err,env=self.borg_env())
            try:
                tar = subprocess.run(['tar','-tf','-'],stdin=extract.stdout,stdout=subprocess.DEVNULL,
                                     stderr=subprocess.PIPE,timeout=7200)
                extract.stdout.close()
                rc = extract.wait(timeout=60)
                if tar.returncode or rc:
                    raise RuntimeError('Rootfs restoration stream failed validation')
            finally:
                if extract.poll() is None:
                    extract.kill()
                    extract.wait()
        if self.stopped(writers) != started:
            raise RuntimeError('Session was started during the backup; removal denied')
        if source_signatures != {str(p):signature(p, hash_content=False) for p in paths}:
            raise RuntimeError('Mounted data changed; removal denied')
        result = dict(container_id=c['Id'], name=name, verified_at=time.time(), data_archive=path_archive, started=started,
                      rootfs_archive=name_archive, signatures=source_signatures,
                      sidecar_id=sidecar['Id'] if sidecar else None, repository=self.c['borg_repo'],
                      retained_workspace=str(self.retained_workspace(c)) if self.retained_workspace(c) else None)
        atomic(destfile,result)
        self.audit('end-preserved',name=name,data_archive=path_archive,rootfs_archive=name_archive)
        return result

    def stopped(self, names):
        """StartedAt of each container; raises unless all are stopped."""
        out = {}
        for n in names:
            r = subprocess.run([DOCKER,'inspect',n],capture_output=True)
            if r.returncode:
                raise RuntimeError(f'Cannot inspect {n}; removal denied')
            st = json.loads(r.stdout)[0]['State']
            if st.get('Running') or st.get('Restarting'):
                raise RuntimeError(f'{n} is running during the backup; removal denied')
            out[n] = st['StartedAt']
        return out

    def end_ready(self, c, fresh=0):
        """fresh=N: accept a full check done within N seconds without walking again.
        A walk of ~0.5M files under backup I/O took minutes, past the wrapper's 40 s
        and devd's 60 s rm budget; devd now runs prepare-end (which checks) right
        before rm, so the wrapper only needs that recent result."""
        p = read(self.state / 'prepared' / (c['Id']+'.json'))
        if (not p or c['State']['Running'] or p['container_id'] != c['Id'] or
            p.get('repository')!=self.c['borg_repo'] or time.time()-p.get('verified_at',0)>3600):
            return False
        # A proof only covers the run it was made in: start, write and stop again would leave
        # signatures intact within the fresh window. Proofs without StartedAt are not trusted.
        started = p.get('started')
        if not started or started.get(p.get('name')) != c['State']['StartedAt']:
            return False
        if p.get('sidecar_id'):
            r=subprocess.run([DOCKER,'inspect',p['sidecar_id']],capture_output=True)
            if r.returncode==0:
                st=json.loads(r.stdout)[0]['State']
                if st['Running'] or st['StartedAt']!=started.get('dind-'+p['name']):
                    return False
        if fresh and time.time()-p.get('checked_at',p.get('verified_at',0)) < fresh:
            return True
        # prepare_end signed the sources before and after the archive with both writers
        # stopped. Re-hashing tens of GiB here ran past devd's 60 s lifecycle
        # timeout, so End could never finish. Any later write changes ctime/size/inode.
        for path,saved in p['signatures'].items():
            meta = [tuple(x[:7]) + (None if stat.S_ISREG(x[1]) else x[7],) for x in saved]
            if signature(path, hash_content=False) != meta:
                return False
        return True

    def offload_histories(self, paths):
        # One bounded archive/extraction batch, not one SSH session per tiny file.
        budget=0
        selected=[]
        held=held_files(paths)
        stats={p:s for p in paths if (s:=stat_or_none(p))}
        for p in sorted(stats,key=lambda p:stats[p].st_mtime):
            s=stats[p]
            if len(selected)>=2048:break
            if budget+s.st_size>512*2**20 and selected:
                continue
            if p in held:
                continue
            selected.append(p)
            budget+=s.st_size
        if selected:
            archive,before=self.archive(selected,'history')
            dest=self.c['borg_repo']+'::'+archive
            # Extract into a new private temporary directory, then compare hashes
            # of EVERY file. Temporary use is normally <=512 MiB; one larger file
            # may form its own batch so oversized histories are not skipped forever.
            if self.disk()['available_bytes']<budget+self.c['reserve_gib']*GIB:
                raise RuntimeError('Insufficient staging reserve; source histories retained')
            with tempfile.TemporaryDirectory(prefix='storage-guard-history-',dir='/var/tmp') as stage:
                run(['borg','--lock-wait','30','extract',dest],env=self.borg_env(),cwd=stage,timeout=7200)
                for p in selected:
                    restored=Path(stage)/str(p.resolve()).lstrip('/')
                    sha=before[str(p.resolve())][0][-1]
                    if not restored.is_file() or digest(restored)!=sha:
                        raise RuntimeError('History restoration hash mismatch; source histories retained')
                held=held_files(selected)
                for p in selected:
                    if p in held or signature(p)!=before[str(p.resolve())]:continue
                    size=p.stat().st_size
                    sha=before[str(p.resolve())][0][-1]
                    p.unlink()
                    self.audit('history-offloaded',path=str(p),bytes=size,sha256=sha,archive=archive)
            self.audit('history-batch-restore-tested',archive=archive,file_count=len(selected),bytes=budget)

    def retention(self):
        # Only pre-defined archived-conversation locations. No active sessions dirs.
        names = run([DOCKER,'volume','ls','--format','{{.Name}}']).decode().splitlines()
        paths=[]
        for n in names:
            if n == 'codex-home' or n.startswith('codex-acct-'):
                base=Path('/var/lib/docker/volumes')/n/'_data'/'archived_sessions'
                if base.is_dir() and not base.is_symlink():
                    for p in base.rglob('*.jsonl'):
                        if p.is_file() and not p.is_symlink() and beneath(p,base) and p.stat().st_mtime < time.time()-self.c['history_local_days']*86400:
                            paths.append(p)
        self.offload_histories(paths)
        # Existing recovery set is offloaded now; kept locally for 30 days.
        recovery=self.root/'_cleanup-recovery'
        marker=self.state/'recovery-offsite.json'
        if recovery.exists() and not marker.exists():
            archive,sigs=self.archive([recovery],'recovery')
            atomic(marker,dict(archive=archive,verified_at=time.time(),signatures=sigs))
        # Automatic local recovery deletion is intentionally only for immutable,
        # verified sets after the retention interval, never merely by mtime.
        saved=read(marker)
        if saved and recovery.exists() and time.time()-saved['verified_at']>self.c['recovery_local_days']*86400:
            expected={k:[tuple(x) for x in v] for k,v in saved['signatures'].items()}
            if expected=={str(recovery):signature(recovery)} and not referenced(recovery):
                self.borg(['extract','--dry-run',self.c['borg_repo']+'::'+saved['archive']])
                shutil.rmtree(recovery)
                self.audit('recovery-local-offloaded',archive=saved['archive'])
        # Independent namespace; never prune regular devbox-* backups here.
        self.borg(['prune','--glob-archives','storage-guard-*','--keep-within',str(self.c['offsite_keep_days'])+'d','--keep-monthly','12',self.c['borg_repo']])
        self.borg(['compact',self.c['borg_repo']])

    def sweep(self):
        started=time.time()
        registry=read(self.state/'registry.json',{})
        inventory=read(self.state/'inventory.json',{})
        live={r['name'] for r in inventory.get('sessions',[])}
        if time.time()-inventory.get('time',0)>self.c['inventory_max_age_seconds']:
            raise RuntimeError('Stale inventory; no automatic cleanup')
        grace=self.c.get('release_grace_hours',1)*3600
        report=[dict(path=e['path'],owner=e.get('session'),reason=e.get('purpose','Ownership/release review needed'))
                for e in registry.values() if not e.get('released_at') and not e.get('removed_at')]
        mounts=[m['Source'] for c in read(self.state/'containers.json',[]) for m in c['Mounts']]
        self.release_idle(registry,mounts)
        bare_roots=[self.root/g.split('/')[0] for g in self.c.get('bare_repo_worktree_globs',[])]
        todo={}
        for key,e in registry.items():
            if not e.get('released_at') or e.get('removed_at') or (e['session'] in live and time.time()-e['released_at']<grace):
                continue
            # Only explicitly released host worktrees. Container-only paths need
            # end preservation and are not traversed through stale /proc roots.
            p=Path(e['path'])
            owner=self.root/'_sessions'/e['session']
            bare_helper=(e.get('created_by_guard') and '.git/.claude/worktrees/' in str(p)
                         and any(beneath(p,r) for r in bare_roots))
            if not (beneath(p,owner) or bare_helper) or not p.exists() or p.is_symlink() or referenced(p):
                continue
            if any(m==str(p) or beneath(m,p) for m in mounts):
                continue
            if not (p/'.git').is_file():
                report.append(dict(path=str(p),reason='Not a linked worktree; requires review'))
                continue
            # `.git` is written once by `worktree add`: newer than the release means the path was
            # re-created (possibly by /usr/bin/git, which emits no event) and holds new work.
            if (p/'.git').stat().st_mtime>e['released_at']:
                report.append(dict(path=str(p),owner=e.get('session'),reason='Re-created after release; kept'))
                continue
            try:
                common=Path(run(['/usr/bin/git','-c','safe.directory=*','-C',p,'rev-parse','--path-format=absolute','--git-common-dir']).decode().strip())
            except (RuntimeError,OSError,subprocess.SubprocessError) as err:
                # Registration pruned (agents run `git worktree prune` in their container, where
                # the other sessions' paths do not exist): HEAD/index are gone, the files are
                # archived and removed directly. Any other git failure needs a human.
                if not self.registration_pruned(p,self.root/'_sessions'/e['session']):
                    report.append(dict(path=str(p),owner=e.get('session'),reason='Git failed; requires review: '+str(err)[-300:]))
                    continue
                common=None
            if common is not None and not beneath(common,self.root):
                continue
            todo[key]=(p,common)
        orphans=self.orphan_sessions(report,mounts,grace)
        # A released worktree inside an orphaned session goes with that session's directory.
        todo={k:v for k,v in todo.items() if not any(beneath(v[0],o) for o in orphans)}
        # Clean worktrees whose HEAD is on a remote hold nothing Git does not already have:
        # remove them without an archive. Backing up these ~13 GB checkouts pushed every
        # sweep past its time limit, so nothing was removed at all.
        for key,(p,common) in list(todo.items()):
            if common is None or not self.in_git(p):
                continue
            del todo[key]
            e=registry[key]
            try:
                # The checks above can take a while: re-check the release, references and contents.
                again=read(self.state/'registry.json',{}).get(key,{})
                if (again.get('released_at')!=e['released_at'] or (p/'.git').stat().st_mtime>e['released_at']
                        or referenced(p) or not self.in_git(p)):
                    report.append(dict(path=str(p),owner=e.get('session'),reason='In use or changed before removal; kept'))
                    continue
                pinned=self.pin_history(p)
                self.remove_worktree(p,self.root/'_sessions'/e['session'])
            except (RuntimeError,OSError,subprocess.SubprocessError) as err:
                # Not removed: fall back to the archive path instead of retrying this forever.
                if p.exists():
                    todo[key]=(p,common)
                self.audit('released-worktree-cleanup-failed',path=str(p),error=str(err)[-300:])
                continue
            e.update(removed_at=time.time(),archive=None)
            self.audit('released-worktree-removed-in-git',path=str(p),pinned_commits=pinned)
        self.save_removals(registry)
        # An auto-release covers only worktrees whose files are all in Git. One that changed or
        # could not be removed is never archived and removed under its agent: the release is
        # dropped and the next sweep judges the worktree afresh.
        back=[k for k,e in registry.items() if e.get('auto_released') and not e.get('removed_at')]
        for k in back:
            todo.pop(k,None)
        self.set_release(registry,back,None)
        # The rest is archived in bounded batches, each removed and recorded before the next:
        # one archive of everything (31-46 checkouts, ~3 h) outlived the unit timeout and lost all progress.
        batch_size=max(1,self.c.get('sweep_batch_size',8))
        deadline=started+self.c.get('sweep_budget_seconds',9000)
        pending=list(todo.items())
        while pending or orphans:
            batch_orphans,orphans=orphans[:batch_size],orphans[batch_size:]
            n=max(0,batch_size-len(batch_orphans))
            self.sweep_batch(dict(pending[:n]),batch_orphans,registry,report)
            pending=pending[n:]
            self.save_removals(registry)
            if (pending or orphans) and time.time()>=deadline:
                self.notify('sweep-backlog',f'Údržba disku nestihla {len(pending)+len(orphans)} uvolněných worktrees/sessions; pokračuje při dalším běhu.')
                break
        atomic(self.state/'review.json',dict(time=time.time(),candidates=report))

    def as_owner(self, p):
        """Command prefix that drops root to the owner of p; refuses root-owned paths."""
        s=Path(p).stat()
        if os.geteuid()==0 and not s.st_uid:
            raise RuntimeError('Root-owned worktree: repo filters would run as root')
        return ['setpriv',f'--reuid={s.st_uid}',f'--regid={s.st_gid}','--clear-groups'] if os.geteuid()==0 else []

    def release_idle(self, registry, mounts):
        """Agents rarely release their worktrees (45 clean, pushed ones, ~180 GB, sat untouched for
        four days). A session worktree that holds nothing outside Git and saw no Git activity for
        idle_release_hours is released as if its agent had; the sweep then re-checks and removes it."""
        idle=self.c.get('idle_release_hours',12)*3600
        keys=[]
        for key,e in registry.items():
            if e.get('released_at') or e.get('removed_at') or not e.get('session'):
                continue
            p=Path(e['path'])
            owner=self.root/'_sessions'/e['session']
            try:
                if (not any(beneath(p,owner/rel) for rel in ('.worktrees','.claude/worktrees')) or p.is_symlink()
                        or not (p/'.git').is_file() or any(m==str(p) or beneath(m,p) for m in mounts)):
                    continue
                admin=self.admin_dir(p,owner)
                # Cheap checks first; in_git runs `git status` on a multi-GB checkout.
                if (not admin or time.time()-self.last_git_activity(p,admin)<idle or self.kept_by_git(admin)
                        or referenced(p) or not self.in_git(p)):
                    continue
            except OSError:   # removed by its agent meanwhile
                continue
            keys.append(key)
            self.audit('idle-worktree-released',path=str(p),session=e['session'])
        self.set_release(registry,keys,time.time()-self.c.get('release_grace_hours',1)*3600-1)

    def set_release(self, registry, keys, released):
        """Set (or with None drop) an automatic release in memory and in the registry file, which
        inventory updates meanwhile: a newer agent event for the entry wins."""
        if not keys:
            return
        current=read(self.state/'registry.json',{})
        for key in keys:
            e,now=registry[key],current.get(key)
            if now and now.get('released_at')==e.get('released_at') and now.get('created_at')==e.get('created_at') \
                    and not now.get('removed_at'):
                for d in (now,e):
                    if released is None:
                        d.pop('released_at',None);d.pop('auto_released',None)
                    else:
                        d.update(released_at=released,auto_released=True)
        atomic(self.state/'registry.json',current)

    def kept_by_git(self, admin):
        """State that lives only in the worktree's admin dir and goes with `worktree remove`: a
        paused rebase/merge/bisect, worktree-only refs, or a lock the agent gave a reason for
        (`worktree add --lock` alone writes "added with --lock" or nothing)."""
        if any((admin/n).exists() for n in ('rebase-merge','rebase-apply','MERGE_HEAD','CHERRY_PICK_HEAD',
                                             'REVERT_HEAD','BISECT_LOG','sequencer')):
            return True
        # Git creates refs/ empty in every worktree; only refs written into it matter.
        if any(f.is_file() for f in (admin/'refs').rglob('*')):
            return True
        lock=admin/'locked'
        return lock.is_file() and lock.read_text(errors='replace').strip() not in ('','added with --lock')

    def last_git_activity(self, p, admin):
        """Newest change to the worktree's top level, `.git` or its admin files (HEAD, index,
        reflog, fetch)."""
        files=[p,p/'.git']+[admin/n for n in ('HEAD','index','logs/HEAD','ORIG_HEAD','FETCH_HEAD')]
        return max(f.stat().st_mtime for f in files if f.exists())

    def owner_git(self, p, args, input=None):
        """Git in an agent-writable repo runs as the worktree's owner: `status` executes
        repo-configured fsmonitor/clean filters, which must never run as root."""
        return run(self.as_owner(p)+['/usr/bin/git','-c','safe.directory=*','-c','core.fsmonitor=false','-C',p,*args],
                   timeout=600,env={**os.environ,'HOME':'/nonexistent','GIT_OPTIONAL_LOCKS':'0'},input=input)

    def in_git(self, p):
        """True when the files of the worktree are all in Git: no changes (also hidden by
        skip-worktree/assume-unchanged; sparse-checkout gaps are fine), no untracked files, no submodules, HEAD on a remote,
        ignored only regenerable dirs. Its commit history is kept by pin_history()."""
        if (Path(p)/'.gitmodules').exists():
            return False
        try:
            for entry in filter(None,self.owner_git(p,['ls-files','-v','-z']).split(b'\0')):
                tag,name=entry[:1],entry[2:]
                # Skip-worktree hides edits, except on files a sparse checkout left out of the
                # tree (client.py): absent from disk, they hold nothing that is not in Git.
                if tag.islower() or (tag==b'S' and os.path.lexists(os.path.join(os.fsencode(p),name))):
                    return False
            status=self.owner_git(p,['status','--porcelain=v1','-z','--untracked-files=all','--ignored=matching'])
            if self.owner_git(p,['rev-list','--max-count=1','HEAD','--not','--remotes']).strip():
                return False
        except (RuntimeError,OSError,subprocess.SubprocessError):
            return False
        for entry in filter(None,status.split(b'\0')):
            # Only a whole ignored directory such as `node_modules/`, never a file inside one.
            name=entry[3:].decode(errors='replace')
            if not entry.startswith(b'!! ') or not name.endswith('/') or Path(name).name not in REGENERABLE:
                return False
        return True

    def pin_history(self, p):
        """`worktree remove` deletes the worktree's HEAD reflog, the only ref to commits left
        behind by a rebase, amend or detached checkout; a remote-tracking ref alone may be
        pruned later. Pin HEAD and those commits in the shared repo, which stays."""
        log=Path(self.owner_git(p,['rev-parse','--absolute-git-dir']).decode().strip())/'logs'/'HEAD'
        tips=[self.owner_git(p,['rev-parse','HEAD']).decode().strip()]
        if log.exists():
            tips+=[l.split()[1] for l in log.read_text(errors='replace').splitlines() if len(l.split())>1]
        tips=[t for t in dict.fromkeys(tips) if re.fullmatch(r'[0-9a-f]{40,64}',t)]
        unreachable=set(self.owner_git(p,['rev-list','--ignore-missing',*tips,'--not','--branches','--tags']).decode().split())
        lost=[t for t in tips if t in unreachable]
        if lost:
            self.owner_git(p,['update-ref','--stdin'],input=''.join(f'update refs/devbox/released/{t} {t}\n' for t in lost).encode())
        self.expire_pins(p)
        return len(lost)

    def expire_pins(self, p):
        """Drop pins a branch or tag now holds, and pins of commits older than released_pin_days."""
        rows=[l.split() for l in self.owner_git(p,['for-each-ref','--format=%(refname) %(objectname) %(committerdate:unix)',
                                                    'refs/devbox/released/']).decode().splitlines()]
        if not rows:
            return 0
        unreachable=set(self.owner_git(p,['rev-list','--no-walk=unsorted',*{r[1] for r in rows},'--not','--branches','--tags']).decode().split())
        cutoff=time.time()-self.c.get('released_pin_days',90)*86400
        stale=[ref for ref,sha,when in rows if sha not in unreachable or int(when)<cutoff]
        if stale:
            self.owner_git(p,['update-ref','--stdin'],input=''.join(f'delete {r}\n' for r in stale).encode())
        return len(stale)

    def save_removals(self, registry):
        # Re-read: agents release more worktrees while the archive runs (minutes to hours).
        current=read(self.state/'registry.json',{})
        for key,e in registry.items():
            # Only the same release cycle: a `created` meanwhile cleared it on purpose.
            if 'removed_at' in e and key in current and current[key].get('released_at')==e.get('released_at'):
                current[key].update(removed_at=e['removed_at'],archive=e['archive'])
        atomic(self.state/'registry.json',current)

    def sweep_batch(self, todo, orphans, registry, report):
        # HEAD, index and reflog of an orphan live in its registration (admin) dir: archive it too.
        orphan_admin=[a for a in (self.admin_dir(o,o) for o in orphans) if a and a.is_dir()]
        # Shared bare repo goes into every batch archive; borg deduplicates it.
        shared=list(dict.fromkeys([x for _,c in todo.values() if c for x in self.git_storage(c)]+orphan_admin))
        try:
            # Removal also deletes each worktree's registration (HEAD, index, reflog): check it in the archive too.
            regs,unparsed={},[]
            for p,owner in [(p,self.root/'_sessions'/registry[k]['session']) for k,(p,_) in todo.items()]+[(o,o) for o in orphans]:
                try:
                    a=self.admin_dir(p,owner,strict=True)
                except RuntimeError:
                    unparsed.append(p);continue
                if a and a.is_dir():regs[p]=a
            archive,sigs=self.archive([p for p,_ in todo.values()]+orphans,'worktrees',shared,require_stable=False,registrations=regs)
        except (RuntimeError,OSError,subprocess.SubprocessError) as err:
            self.audit('released-worktree-archive-failed',paths=[str(p) for p,_ in todo.values()]+list(map(str,orphans)),error=str(err)[-300:])
            report.append(dict(path='(batch)',reason='Archive of released worktrees failed: '+str(err)[-300:]))
            return
        for p in unparsed:
            # Its registration cannot be located, so it cannot be checked in the archive: keep it.
            sigs.pop(str(p.resolve()),None)
            self.audit('worktree-pointer-unreadable',path=str(p),archive=archive)
        try:
            # The archive can take hours: a session may have claimed its directory meanwhile.
            live=self.devd_sessions() if orphans else set()
        except Exception as err:  # fail closed
            report.append(dict(path=str(self.root/'_sessions'),reason='devd sessions unavailable after archive; ended sessions kept: '+str(err)[-200:]))
            orphans=[]
        for p in orphans:
            owner=p.name[:-len('.git')] if p.name.endswith('.git') else p.name  # own bare clone: see orphan_sessions
            try:
                if owner in live or self.container_exists(owner) or referenced(p) or sigs.get(str(p.resolve()))!=signature(p.resolve()):
                    report.append(dict(path=str(p),reason='Ended session changed or in use during archive; kept'))
                    continue
                self.keep_detached_head(p)
                self.remove_unregistered(p,p)
            except (RuntimeError,OSError,subprocess.SubprocessError) as err:
                report.append(dict(path=str(p),reason='Ended session cleanup failed; requires review: '+str(err)[-300:]))
                self.audit('ended-session-cleanup-failed',path=str(p),error=str(err)[-300:])
                continue
            self.audit('ended-session-offloaded',path=str(p),archive=archive)
        for key,(p,common) in todo.items():
            e=registry[key]
            try:
                if referenced(p) or sigs.get(str(p.resolve()))!=signature(p.resolve()):
                    report.append(dict(path=str(p),owner=e.get('session'),reason='Changed or in use during archive; kept'))
                    continue
                if common is not None:
                    self.remove_worktree(p,self.root/'_sessions'/e['session'])
                else:
                    self.remove_unregistered(p,self.root/'_sessions'/e['session'])
            except (RuntimeError,OSError,subprocess.SubprocessError) as err:
                report.append(dict(path=str(p),owner=e.get('session'),reason='Released, but cleanup failed; requires review: '+str(err)[-300:]))
                self.audit('released-worktree-cleanup-failed',path=str(p),error=str(err)[-300:])
                continue
            e['removed_at']=time.time()
            e['archive']=archive
            self.audit('released-worktree-offloaded',path=str(p),archive=archive)

    def devd_sessions(self):
        with urllib.request.urlopen(self.c['sessions_url'], timeout=10) as r:
            return {s['id'] for s in json.load(r)}

    def container_exists(self, name):
        return subprocess.run([DOCKER,'inspect','--type','container',name],capture_output=True).returncode==0

    def orphan_sessions(self, report, mounts, grace):
        """Session directories no session owns any more: unknown to devd, no container (a
        retained Codex workspace, a kept worktree after autoEnd, a failed start). Chats live in
        _chat-archive / codex-home, not here. Unreachable devd = nothing is an orphan."""
        try:
            live=self.devd_sessions()
        except Exception as err:  # fail closed: without devd's list nothing may be removed
            report.append(dict(path=str(self.root/'_sessions'),reason='devd sessions unavailable; ended sessions not cleaned: '+str(err)[-200:]))
            return []
        names={c['Name'].lstrip('/') for c in read(self.state/'containers.json',[])}
        if not live and any(n.startswith('dev-') for n in names):
            # Session containers exist but devd lists none: a wrong/fresh DB or another service
            # answering — treat as unavailable rather than "every directory is an orphan".
            report.append(dict(path=str(self.root/'_sessions'),reason='devd lists no sessions while session containers exist; ended sessions not cleaned'))
            return []
        out=[]
        base=self.root/'_sessions'
        for d in sorted(base.iterdir()) if base.is_dir() else []:
            # `<id>.git` is session <id>'s own bare clone (DEVBOX-182). Its worktree's registration lives
            # in it, so it goes only after that worktree has gone.
            owner=d.name[:-len('.git')] if d.name.endswith('.git') else d.name
            if not d.name.startswith('dev-') or d.is_symlink() or not d.is_dir() or owner in live or owner in names:
                continue
            if owner!=d.name and (base/owner).exists():
                continue
            newest=max(x.stat().st_mtime for x in (d,d/'.git') if x.exists())
            if time.time()-newest<grace or self.container_exists(owner) or referenced(d):
                continue
            if any(m==str(d) or beneath(m,d) for m in mounts):
                continue
            out.append(d)
        return out

    def admin_dir(self, p, owner, strict=False):
        """strict: a `.git` file without a gitdir line raises instead of meaning "no registration"."""
        try:
            admin=(p/'.git').read_text().split('gitdir:',1)[1].strip()
        except OSError:
            return None
        except IndexError:
            if strict:raise RuntimeError(f'Unreadable worktree pointer {p/".git"}')
            return None
        # A relative gitdir is relative to the worktree, as git reads it.
        admin=owner/admin[len('/workspace/'):] if admin.startswith('/workspace/') else p/admin
        return admin if admin.parent.name=='worktrees' and beneath(admin,self.root) else None

    def claimed_elsewhere(self, admin, owner, target):
        """Sessions share the bare repo and reuse names (w, w1 both registered as
        /workspace/.worktrees/w/.git): True when another session's worktree at that path
        still points its `.git` to admin, i.e. the registration is not ours to change."""
        if not target.startswith('/workspace/') or not target.endswith('/.git'):
            return False
        rel=target[len('/workspace/'):-len('/.git')]
        return any(s!=owner and self.admin_dir(s/rel,s)==admin for s in (self.root/'_sessions').iterdir())

    def remove_worktree(self, p, owner):
        """Git removes the worktree and its registration. A worktree added inside the container
        is registered as /workspace/..., which `worktree remove <host path>` never matches
        ("is not a working tree"): point that one registration at the host path first.
        Double force: agents lock some of theirs."""
        admin=self.admin_dir(p,owner)
        gitdir=admin/'gitdir' if admin else None
        target=gitdir.read_text().strip() if gitdir and gitdir.is_file() else ''
        if target.startswith('/workspace/') and owner/target[len('/workspace/'):]==p/'.git':
            if self.claimed_elsewhere(admin,owner,target):
                raise RuntimeError(f'Registration {admin} is also claimed by another session')
            # As the owner: agents control the admin dir, root must not write through their symlinks.
            run(self.as_owner(p)+['/usr/bin/tee',gitdir],input=f'{p}/.git\n'.encode())
            self.audit('worktree-registration-rewritten',path=str(p),admin=str(admin),was=target)
        run(['/usr/bin/git','-c','safe.directory=*','-C',p,'worktree','remove','--force','--force',str(p)])

    def keep_detached_head(self, p):
        """Commits reachable only from a detached HEAD (agent mid-rebase or on a bare sha) would
        be garbage-collected once the registration goes; pin them under refs/devbox/ended/."""
        admin=self.admin_dir(p,p)
        if not admin or not (admin/'HEAD').is_file():
            return
        head=(admin/'HEAD').read_text().strip()
        if head.startswith('ref:') or not re.fullmatch(r'[0-9a-f]{40,64}',head):
            return
        common=(admin/(admin/'commondir').read_text().strip()).resolve() if (admin/'commondir').is_file() else admin.parent.parent
        run(['/usr/bin/git','-c','safe.directory=*','--git-dir',common,'update-ref','refs/devbox/ended/'+p.name,head])

    def registration_pruned(self, p, owner):
        """True only when `.git` names an admin dir under <bare>/worktrees/ inside the root
        whose bare repo still exists but the admin dir itself is gone."""
        try:
            admin=(p/'.git').read_text().split('gitdir:',1)[1].strip()
        except (OSError,IndexError):
            return False
        admin=owner/admin[len('/workspace/'):] if admin.startswith('/workspace/') else Path(admin)
        return (admin.is_absolute() and admin.parent.name=='worktrees' and beneath(admin,self.root)
                and (admin.parent.parent/'objects').is_dir() and not admin.exists())

    def remove_unregistered(self, p, owner):
        """Delete an archived worktree whose Git registration is broken, plus a leftover
        registration that still names it (git would otherwise refuse that path/branch again)."""
        try:
            admin=Path((p/'.git').read_text().split('gitdir:',1)[1].strip())
        except (OSError,IndexError):
            admin=None
        shutil.rmtree(p)
        if admin and str(admin).startswith('/workspace/'):
            admin=owner/str(admin)[len('/workspace/'):]
        if not admin or admin.parent.name!='worktrees' or not admin.is_dir() or not beneath(admin,self.root):
            return
        try:
            target=(admin/'gitdir').read_text().strip()
        except OSError:
            return
        mapped=owner/target[len('/workspace/'):] if target.startswith('/workspace/') else Path(target)
        if mapped!=p/'.git':
            return
        if self.claimed_elsewhere(admin,owner,target):
            self.audit('registration-kept-claimed-elsewhere',path=str(p),admin=str(admin))
            return
        shutil.rmtree(admin)

    def cache_maintenance(self):
        # Content-addressed npm download blobs only. Never remove _npx executables,
        # node_modules, browsers, environments or user files from arbitrary caches.
        base=Path('/var/lib/docker/volumes/claude-home/_data/.cache/npm/_cacache/content-v2')
        if not base.is_dir() or base.is_symlink():return
        for proc in Path('/proc').iterdir():
            if not proc.name.isdigit():continue
            try:
                args=(proc/'cmdline').read_bytes().replace(b'\0',b' ').lower()
                if (b'npm' in args or b'pnpm' in args) and any(b' '+w+b' ' in args for w in (b'install',b'ci',b'add',b'exec',b'dlx')):
                    self.audit('npm-cache-maintenance-deferred',reason='Package installation/execution active')
                    return
            except FileNotFoundError:pass
        blobs=[p for p in base.rglob('*') if p.is_file() and not p.is_symlink() and beneath(p,base)]
        stats={p:s for p in blobs if (s:=stat_or_none(p))}
        total=sum(s.st_size for s in stats.values())
        removed=0
        for p in sorted(stats,key=lambda p:max(stats[p].st_atime,stats[p].st_mtime)):
            if total<=5*GIB:break
            s=stats[p]
            if max(s.st_atime,s.st_mtime)>time.time()-7*86400 or referenced(p):continue
            try:
                p.unlink()
            except FileNotFoundError:
                pass  # npm removed it meanwhile; the space is freed either way
            total-=s.st_size;removed+=s.st_size
        self.audit('npm-download-cache-evicted',bytes=removed,remaining_bytes=total)

    def docker_maintenance(self):
        # Explicitly disposable images only. Never prune unknown images/volumes.
        ids=run([DOCKER,'ps','--format','{{.Names}}']).decode().splitlines()
        for name in [None]+[n for n in ids if n.startswith('dind-dev-')]:
            prefix=[DOCKER] if name is None else [DOCKER,'exec',name,'docker']
            try:
                run(prefix+['image','prune','--all','--force','--filter','label=devbox.disposable=true','--filter','until=168h'],timeout=600)
                run(prefix+['builder','prune','--force','--filter','until=168h','--keep-storage','2GB'],timeout=600)
            except RuntimeError:
                # A session ended between `docker ps` and the exec; the next run covers the rest.
                if name is None or running(name):
                    raise
                self.audit('session-stopped-during-maintenance',name=name)
        self.audit('disposable-docker-maintenance')


def main():
    a=argparse.ArgumentParser()
    a.add_argument('--config',type=Path,default=DEFAULT_CONFIG)
    a.add_argument('command',choices=['sample','inventory','inventory-new','sweep','retention','prepare-end','docker-maintenance','cache-maintenance','status'])
    a.add_argument('name',nargs='?')
    args=a.parse_args()
    g=Guard(read(args.config))
    if args.command=='status':
        print(json.dumps(dict(disk=read(g.state/'disk.json'),inventory=read(g.state/'inventory.json'),
                              review=read(g.state/'review.json')),indent=2))
        return
    # Separate locks: sampling must continue while a large offsite archive runs.
    lock_name='archive' if args.command in ('retention','sweep','prepare-end') else 'inventory' if args.command=='inventory-new' else args.command
    with (g.state/(lock_name+'.lock')).open('w') as lock:
        try:
            # The two inventory units write the same files and wait for each other like archive
            # jobs do; failing instead would report every overlap of the hourly and a lifecycle run.
            fcntl.flock(lock,fcntl.LOCK_EX if lock_name in ('archive','inventory') else fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another '+lock_name+' job is still running; retry later')
        if args.command=='prepare-end':
            result=g.prepare_end(args.name or '')
        else:
            result=getattr(g,args.command.replace('-','_'))()
        if result is not None:
            if args.command=='prepare-end':
                result={k:v for k,v in result.items() if k!='signatures'}
            print(json.dumps(result,indent=2))


if __name__=='__main__':
    try:
        main()
    except Exception as e:
        print('devbox-storage: '+str(e),file=sys.stderr)
        sys.exit(1)
