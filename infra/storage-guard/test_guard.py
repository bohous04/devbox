import fcntl
import importlib.util
import json
import os
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from unittest.mock import Mock
from types import SimpleNamespace

HERE=Path(__file__).parent
def module(name):
    s=importlib.util.spec_from_file_location(name,HERE/(name+'.py'))
    m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
guard=module('guard');client=module('client')


def listing(args,drop=()):
    """What `borg list --json-lines ARCHIVE pp:...` prints for these paths as they are on disk
    (an archive of them); `drop` leaves names out, as borg does with a file it could not read."""
    out=[]
    for pat in [a for a in args if a.startswith('pp:')]:
        root=Path('/'+pat[3:])
        for q in [root,*sorted(root.rglob('*'))]:
            if q.name in drop:continue
            st=q.lstat();kind=guard.stat.filemode(st.st_mode)[0]
            if kind=='s':continue
            out.append(json.dumps(dict(type=kind,mode=guard.stat.filemode(st.st_mode),path=str(q).lstrip('/'),healthy=True,
                                       source='',size=st.st_size if kind in '-l' else 0)))
    return '\n'.join(out).encode()
host=module('host-docker')


class Safety(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.root=Path(self.tmp.name).resolve()
        self.cfg=json.loads((HERE/'config.example.json').read_text())
        self.cfg.update(root=str(self.root),state_dir=str(self.root/'state'))
        self.g=guard.Guard(self.cfg)
        # Listings go through whatever fake a test installs as borg (borg_lines has its own tests).
        self.g.borg_lines=lambda args:iter(self.g.borg(args).splitlines())
    def tearDown(self):self.tmp.cleanup()

    def agent_owned(self):
        """As root the guard refuses root-owned worktrees (as_owner): hand the fixtures to an
        unprivileged owner, as an agent's files are on the devbox. A no-op for a normal user."""
        if os.geteuid():return
        os.chmod(self.root,0o755)
        for p in [self.root,*self.root.rglob('*')]:os.lchown(p,65534,65534)

    @patch.dict(os.environ, {'DEVBOX_STORAGE_GUARD': '1'})
    def test_pressure_blocks_only_expanding_commands(self):
        self.assertTrue(client.expanding('git',['-C','repo','worktree','add','new']))
        self.assertTrue(client.expanding('git',['-c','safe.directory=*','clone','source']))
        self.assertTrue(client.expanding('docker',['buildx','build','.']))
        self.assertFalse(client.expanding('git',['status']))
        self.assertFalse(client.expanding('git',['worktree','remove','old']))
        self.assertFalse(client.expanding('docker',['exec','db','psql']))
        self.assertFalse(client.expanding('docker',['compose','ps']))
        self.assertTrue(client.expanding('docker',['compose','up','-d']))
        self.assertIsNotNone(client.preflight({'blocked':True,'reserve_bytes':0,'reason':'test'}))
        self.assertIsNone(client.preflight({'blocked':False,'reserve_bytes':0,'measured_at':time.time()}))

    @patch.dict(os.environ, {'DEVBOX_STORAGE_GUARD': '1'})
    def test_stale_inventory_does_not_admit_more_copies(self):
        self.assertIsNotNone(client.preflight({'reserve_bytes':0,'measured_at':time.time()-20000}))

    def test_hosts_without_the_guard_are_never_blocked(self):
        # No DEVBOX_STORAGE_GUARD from devd and no published state: plain pass-through,
        # even inside a session and even with an empty inventory.
        env = {k: v for k, v in os.environ.items() if k != 'DEVBOX_STORAGE_GUARD'}
        env['DEVD_SESSION_ID'] = 'dev-acme-web'
        with patch.dict(os.environ, env, clear=True), patch.object(client, 'STATE', Path('/nonexistent/state.json')):
            self.assertIsNone(client.preflight({}))
            self.assertIsNone(client.preflight({'blocked': True, 'reserve_bytes': 0}))
        with patch.dict(os.environ, {**env, 'DEVBOX_STORAGE_GUARD': '1'}, clear=True), patch.object(client, 'STATE', Path('/nonexistent/state.json')):
            self.assertIsNotNone(client.preflight({}))

    def test_collect_events_drops_unusable_records_and_writes_registry_once(self):
        control=self.root/'control';events=control/'storage-events';events.mkdir(parents=True)
        good=dict(kind='created',time=1.0,session='dev-a',path='/srv/x',purpose='t')
        (events/'good.json').write_text(json.dumps(good))
        (events/'other.json').write_text(json.dumps({**good,'session':'dev-b'}))  # not this session
        (events/'nopath.json').write_text(json.dumps({**good,'path':None}))
        (events/'broken.json').write_text('{not json')
        (events/'notime.json').write_text(json.dumps({k:v for k,v in good.items() if k!='time'}))
        writes=[]
        real=guard.atomic
        with patch.object(guard,'beneath',return_value=True), \
             patch.object(guard,'atomic',side_effect=lambda *a,**k:(writes.append(a[0]),real(*a,**k))):
            self.g.collect_events([dict(name='dev-a',control=str(control))])
        self.assertEqual(list(events.iterdir()),[])
        self.assertEqual(len(writes),1)
        self.assertIn('dev-a:/srv/x',guard.read(self.g.state/'registry.json'))

    def test_bare_repo_worktree_globs_come_from_config(self):
        self.assertEqual(self.g.c.get('bare_repo_worktree_globs', []), [])

    def test_signature_detects_replacement_even_same_size_and_mtime(self):
        p=self.root/'file';p.write_text('one');s=p.stat();old=guard.signature(p)
        p.unlink();p.write_text('two');os.utime(p,ns=(s.st_atime_ns,s.st_mtime_ns))
        self.assertNotEqual(old,guard.signature(p))

    def test_signature_accepts_fifo_and_detects_its_replacement(self):
        d=self.root/'dind';d.mkdir();f=d/'auxfiles';os.mkfifo(f)
        old=guard.signature(d)
        self.assertEqual(old,guard.signature(d))
        f.unlink();os.mkfifo(f)
        self.assertNotEqual(old,guard.signature(d))
    def test_symlink_escape_is_not_managed(self):
        managed=self.root/'managed';managed.mkdir()
        (managed/'link').symlink_to('/etc')
        self.assertFalse(guard.beneath(managed/'link'/'passwd',managed))
        self.assertFalse(guard.beneath(managed,managed))

    def retained_fixture(self):
        name = 'dev-apps-web-2'
        workspace = self.root / '_sessions' / name
        workspace.mkdir(parents=True)
        (workspace / 'dirty.txt').write_text('keep this')
        bare = self.root / 'apps/web.git'; bare.mkdir(parents=True)
        registry = self.root / 'routes.json'
        route = dict(container=name, cwd=str(workspace), environment_id='devbox_' + name,
                     thread_ids=['11111111-1111-4111-8111-111111111111'],
                     restore=dict(folder='apps', project='apps', repo='web', solo=0,
                                  worktree=str(workspace), bare=str(bare), branch='main'))
        registry.write_text(json.dumps(dict(routes=[route])));registry.chmod(0o600)
        self.g.c.update(remote_registry=str(registry), remote_registry_uid=os.getuid())
        container = dict(Name='/' + name, Mounts=[dict(Source=str(workspace), Destination='/workspace'),
                                                dict(Source=str(bare), Destination=str(bare))])
        return workspace, registry, route, container

    def test_retained_native_workspace_is_not_part_of_deletion_backup(self):
        workspace, registry, route, container = self.retained_fixture()
        extra = self.root / '_claude-projects' / container['Name'].lstrip('/')
        extra.mkdir(parents=True);(extra / 'transcript.jsonl').write_text('archive me')
        self.assertEqual(self.g.retained_workspace(container), workspace)
        paths, shared = self.g.managed_sources(container)
        self.assertEqual(paths, [extra]);self.assertEqual(shared, [])
        self.assertEqual((workspace / 'dirty.txt').read_text(), 'keep this')

    def test_untrusted_or_inconsistent_retention_never_skips_workspace_backup(self):
        workspace, registry, route, container = self.retained_fixture()
        import copy
        variants = []
        for key, value in [('restore_error', 'stale'), ('thread_ids', []), ('thread_ids', ['bad']),
                           ('cwd', str(self.root)), ('environment_id', 'other')]:
            invalid = copy.deepcopy(route);invalid[key] = value;variants.append([invalid])
        invalid = copy.deepcopy(route);invalid['restore']['worktree'] = str(self.root);variants.append([invalid])
        variants.append([route, route])
        for routes in variants:
            registry.write_text(json.dumps(dict(routes=routes)))
            self.assertIsNone(self.g.retained_workspace(container))
            paths, _ = self.g.managed_sources(container)
            self.assertIn(workspace, paths)
        registry.write_text(json.dumps(dict(routes=[route])));registry.chmod(0o666)
        self.assertIsNone(self.g.retained_workspace(container))
        registry.chmod(0o600)
        self.g.c['remote_registry_uid'] = os.getuid() + 1
        self.assertIsNone(self.g.retained_workspace(container))

    def test_archive_warning_never_authorizes_deletion(self):
        p=self.root/'work';p.mkdir();(p/'unique').write_text('important')
        with patch.object(self.g,'borg',side_effect=RuntimeError('rc=1')):
            with self.assertRaises(RuntimeError):self.g.archive([p],'test')
        self.assertEqual((p/'unique').read_text(),'important')

    def test_changed_source_rejected_after_integrity_check(self):
        p=self.root/'work';p.write_text('one')
        def borg(args):
            if args[0]=='extract':p.write_text('two')
            return b''
        with patch.object(self.g,'borg',side_effect=borg):
            with self.assertRaisesRegex(RuntimeError,'changed'):self.g.archive([p],'test')
        self.assertTrue(p.exists())

    def test_end_ready_checks_metadata_without_rehashing(self):
        p=self.root/'work';p.mkdir();(p/'f').write_text('one')
        c={'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}
        guard.atomic(self.g.state/'prepared'/'abc.json',dict(container_id='abc',name='x',started={'x':'t0'},signatures={str(p):guard.signature(p)},repository=self.cfg['borg_repo'],verified_at=time.time()))
        with patch.object(guard,'digest',side_effect=AssertionError('rehash')):
            self.assertTrue(self.g.end_ready(c))
            (p/'f').write_text('two!')
            self.assertFalse(self.g.end_ready(c))
    def test_end_ready_trusts_recent_full_check_only_when_fresh(self):
        p=self.root/'work';p.mkdir();(p/'f').write_text('one')
        c={'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}
        rec=dict(container_id='abc',name='x',started={'x':'t0'},signatures={str(p):guard.signature(p)},repository=self.cfg['borg_repo'],verified_at=time.time())
        guard.atomic(self.g.state/'prepared'/'abc.json',rec)
        (p/'f').write_text('changed!')
        with patch.object(guard,'signature',side_effect=AssertionError('walk')):
            self.assertTrue(self.g.end_ready(c,fresh=300))
        rec['checked_at']=rec['verified_at']=time.time()-400
        guard.atomic(self.g.state/'prepared'/'abc.json',rec)
        self.assertFalse(self.g.end_ready(c,fresh=300))
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':True,'StartedAt':'t0'}},fresh=300))
    def test_shared_git_store_changes_do_not_block_but_owned_ones_do(self):
        own=self.root/'work';own.mkdir();(own/'f').write_text('one')
        shared=self.root/'repo.git';shared.mkdir();(shared/'o').write_text('a')
        calls=[]
        def borg(args,allow_warning=False):
            calls.append((args[0],allow_warning))
            if args[0]=='extract':(shared/'new').write_text('sibling commit')
            return b''
        with patch.object(self.g,'borg',side_effect=borg):
            name,sigs=self.g.archive([own],'test',[shared])
        self.assertEqual(list(sigs),[str(own.resolve())])
        self.assertIn(('create',True),calls)
        def borg2(args,allow_warning=False):
            if args[0]=='extract':(own/'f').write_text('two')
            return b''
        with patch.object(self.g,'borg',side_effect=borg2):
            with self.assertRaisesRegex(RuntimeError,'changed'):self.g.archive([own],'test',[shared])
    def test_read_back_can_be_limited_to_what_removal_deletes(self):
        own=self.root/'work';own.mkdir();(own/'f').write_text('one')
        shared=self.root/'repo.git';shared.mkdir();(shared/'o').write_text('a')
        calls=[]
        def borg(args,allow_warning=False):
            calls.append(args);return listing(args) if args[0]=='list' else b''
        with patch.object(self.g,'borg',side_effect=borg):
            name,_=self.g.archive([own],'test',[shared],verify_only=[own])
            self.g.archive([own],'test',[shared])
        dest=self.cfg['borg_repo']+'::'+name
        extracts=[a for a in calls if a[0]=='extract']
        # pp: = literal path prefix; a pattern that matches nothing makes borg exit 1, which fails the archive.
        self.assertEqual(extracts[0],['extract','--dry-run',dest,'pp:'+str(own.resolve()).lstrip('/')])
        self.assertEqual(len(extracts[1]),3,'without verify_only the whole archive is read back')

    def end_fixture(self):
        """A stopped session whose workspace is a linked worktree of a shared bare repo."""
        common=self.root/'repo.git';(common/'objects').mkdir(parents=True,exist_ok=True)
        admin=common/'worktrees'/'dev-x';admin.mkdir(parents=True,exist_ok=True);(admin/'HEAD').write_text('ref: refs/heads/s\n')
        ws=self.root/'_sessions'/'dev-x';ws.mkdir(parents=True,exist_ok=True);(ws/'.git').write_text(f'gitdir: {admin}\n')
        c={'Id':'abc123456789ff','Name':'/dev-x','State':{'Running':False,'StartedAt':'t0'},
           'Mounts':[{'Source':str(ws),'Destination':'/workspace'},{'Source':str(common),'Destination':str(common)}]}
        return c,ws,common,admin

    def run_prepare_end(self,c,tar_rc=0,during=lambda:None,real_archive=False,sidecar_err=b'Error: No such object: dind-dev-x'):
        borg_calls=[];archived={}
        class Proc:
            def __init__(self,args,**k):
                borg_calls.append(list(map(str,args)));self.stdout=open(os.devnull,'rb')
                if 'extract' in args:during()
            def wait(self,timeout=None):return 0
            def poll(self):return 0
            def kill(self):pass
        def fake_sub_run(args,**k):
            args=list(map(str,args))
            if args[:2]==[guard.DOCKER,'inspect']:
                if args[2]!='dev-x':return SimpleNamespace(returncode=1,stdout=b'[]',stderr=sidecar_err)
                return SimpleNamespace(returncode=0,stdout=json.dumps([c]).encode(),stderr=b'')
            if args[0]=='tar':return SimpleNamespace(returncode=tar_rc,stdout=b'',stderr=b'')
            borg_calls.append(args);return SimpleNamespace(returncode=0,stdout=b'',stderr=b'')
        def fake_archive(paths,kind,shared=(),require_stable=True,verify_only=None,hash_content=True):
            archived.update(paths=paths,shared=shared,verify_only=verify_only)
            return 'data-archive',{str(Path(p).resolve()):guard.signature(Path(p).resolve(),hash_content) for p in paths}
        def fake_borg(args,**k):
            borg_calls.append(['borg',*args]);return listing(args) if args[0]=='list' else b''
        def fake_run(args,**k):
            if list(map(str,args[:2]))==['/usr/bin/git','-c']:
                return (str(Path(c['Mounts'][1]['Source']))+'\n').encode()
            return b''
        with patch.object(guard.subprocess,'run',side_effect=fake_sub_run),patch.object(guard.subprocess,'Popen',Proc), \
             patch.object(guard,'run',side_effect=fake_run),patch.object(self.g,'borg',side_effect=fake_borg):
            if real_archive:
                return self.g.prepare_end('dev-x'),archived,borg_calls
            with patch.object(self.g,'archive',side_effect=fake_archive):
                result=self.g.prepare_end('dev-x')
        return result,archived,borg_calls

    def test_end_reads_back_deleted_data_but_not_the_shared_git_store(self):
        c,ws,common,admin=self.end_fixture()
        _,archived,_=self.run_prepare_end(c)
        self.assertIn(common/'objects',[Path(p) for p in archived['shared']],'shared store is still archived')
        # End deletes the workspace and its worktree registration (git worktree remove); the
        # objects stay on disk, so re-downloading them (28 GiB for the biggest repo) proves nothing.
        self.assertEqual(sorted(map(str,archived['verify_only'])),sorted([str(ws),str(admin.resolve())]))

    def test_end_rootfs_is_read_back_once_through_tar(self):
        c,*_=self.end_fixture()
        result,_,calls=self.run_prepare_end(c)
        rootfs=[a for a in calls if any(x.endswith('::'+result['rootfs_archive']) for x in a)]
        # create, then one authenticated read of every chunk piped through tar; a dry-run before it read it all again.
        self.assertEqual([a[a.index('--lock-wait')+2] if '--lock-wait' in a else a[1] for a in rootfs],['create','extract'])
        self.assertIn('--stdout',rootfs[1])

    def test_unanswered_sidecar_inspect_denies_removal(self):
        # Only "No such object" means there is no sidecar; anything else could hide a running dind.
        c,*_=self.end_fixture()
        with self.assertRaisesRegex(RuntimeError,'Cannot inspect dind-dev-x; removal denied'):
            self.run_prepare_end(c,sidecar_err=b'Cannot connect to the Docker daemon')
        self.assertFalse((self.g.state/'prepared'/(c['Id']+'.json')).exists())

    def test_borg_ssh_gives_up_on_a_stalled_connection(self):
        self.assertIn('-o ServerAliveInterval=30 -o ServerAliveCountMax=4',self.g.borg_env()['BORG_RSH'])

    def test_sweep_batch_keeps_a_worktree_borg_left_a_file_out_of(self):
        # rc=1 is accepted for a batch; a file borg could not read must not authorize removal.
        a=self.root/'a';a.mkdir();(a/'f').write_text('1')
        b=self.root/'b';b.mkdir();(b/'f').write_text('2');(b/'unreadable').write_text('3')
        shared=self.root/'repo.git';shared.mkdir()
        def borg(args,allow_warning=False):
            return listing(args,drop=('unreadable',)) if args[0]=='list' else b''
        with patch.object(self.g,'borg',side_effect=borg):
            _,before=self.g.archive([a,b],'worktrees',[shared],require_stable=False)
        self.assertEqual(list(before),[str(a)])
        log=[json.loads(l) for l in (self.g.state/'actions.jsonl').read_text().splitlines()]
        self.assertIn(dict(archive=log[0]['archive'],paths=[str(b)]),[{k:v for k,v in e.items() if k in('archive','paths')} for e in log if e['action']=='archive-incomplete'])

    def test_sweep_batch_keeps_a_worktree_whose_registration_borg_could_not_read(self):
        # Removing a worktree deletes its registration (HEAD, index, reflog), which is archived
        # only as part of the shared store, where rc=1 is accepted.
        common=self.root/'repo.git';(common/'objects').mkdir(parents=True)
        roots={}
        for n in ('a','b'):
            w=self.root/n;w.mkdir();(w/'f').write_text(n)
            admin=common/'worktrees'/n;admin.mkdir(parents=True);(admin/'HEAD').write_text('x\n');(admin/'index').write_text(n*9)
            roots[w]=admin
        def borg(args,allow_warning=False):
            if args[0]!='list':return b''
            out=[json.loads(l) for l in listing(args).splitlines()]
            return '\n'.join(json.dumps(i) for i in out if i['path']!=str(roots[self.root/'b']/'index').lstrip('/')).encode()
        with patch.object(self.g,'borg',side_effect=borg):
            _,before=self.g.archive(list(roots),'worktrees',[common/'objects'],require_stable=False,registrations=roots)
        self.assertEqual(list(before),[str(self.root/'a')])

    def test_registration_shared_by_two_worktrees_fails_both(self):
        # A copied worktree (cp -a) points at the same registration; a missing index in it must
        # keep both, or removing either deletes the unarchived registration.
        common=self.root/'repo.git';admin=common/'worktrees'/'wt';admin.mkdir(parents=True)
        (admin/'HEAD').write_text('x\n');(admin/'index').write_text('i'*9)
        a=self.root/'a';b=self.root/'b';c=self.root/'c'
        for w in (a,b,c):w.mkdir();(w/'f').write_text(w.name)
        def borg(args,allow_warning=False):
            if args[0]!='list':return b''
            return b'\n'.join(l for l in listing(args).splitlines() if not l.decode().count('/worktrees/wt/index'))
        with patch.object(self.g,'borg',side_effect=borg):
            _,before=self.g.archive([a,b,c],'worktrees',[common/'objects'],require_stable=False,registrations={a:admin,b:admin})
        self.assertEqual(list(before),[str(c)])

    def test_registration_inside_its_own_root_is_not_signed_twice(self):
        a=self.root/'a';admin=a/'nested.git'/'worktrees'/'x';admin.mkdir(parents=True);(admin/'HEAD').write_text('x\n')
        signed=[];real=guard.signature
        def counting(p,*k):
            signed.append(Path(p).resolve());return real(p,*k)
        def borg(args,allow_warning=False):
            return listing(args) if args[0]=='list' else b''
        with patch.object(self.g,'borg',side_effect=borg),patch.object(guard,'signature',side_effect=counting):
            _,before=self.g.archive([a],'worktrees',[],require_stable=False,registrations={a:admin})
        self.assertEqual(list(before),[str(a)])
        self.assertNotIn(admin.resolve(),signed)

    def test_batch_listing_fails_roots_not_the_batch(self):
        item=lambda path,size,**k:dict(dict(type='-',mode='-rw-r--r--',path=path,healthy=True,source='',size=size),**k)
        d=lambda path:dict(type='d',mode='drwxr-xr-x',path=path,healthy=True,source='',size=0)
        def run(expect,items):
            failed=set()
            with patch.object(self.g,'borg',return_value='\n'.join(map(json.dumps,items)).encode()):
                self.g.require_listed('x',expect,['pp:r'],failed)
            return failed
        # Two roots whose names differ only in non-UTF-8 bytes map to one listed name: both fail.
        a,b='/r/w\udcff','/r/w\udcfe'
        sig=lambda root:[(root.rsplit('/',1)[1],0o40755,1,1,0,0,0,None)]
        self.assertEqual(run({a:sig(a),b:sig(b)},[d('r/w?')]),{a,b})
        # A hardlink across roots: borg lists the second link as h..., size 0, source = the first.
        exp={'/r/a':[('a',0o40755,1,1,0,0,0,None),('a/f',0o100644,1,5,4,0,0,None)],
             '/r/b':[('b',0o40755,1,2,0,0,0,None),('b/g',0o100644,1,5,4,0,0,None)]}
        linked=[d('r/a'),item('r/a/f',4),d('r/b'),item('r/b/g',0,mode='hrw-r--r--',source='r/a/f')]
        self.assertEqual(run(exp,linked),set())
        # The first link differs: its root fails, and so does the root of the link that relies on it.
        linked[1]=item('r/a/f',3)
        self.assertEqual(run(exp,linked),{'/r/a','/r/b'})

    def test_end_rootfs_that_tar_cannot_decode_denies_removal(self):
        c,*_=self.end_fixture()
        with self.assertRaisesRegex(RuntimeError,'validation'):
            self.run_prepare_end(c,tar_rc=2)
        self.assertFalse((self.g.state/'prepared'/(c['Id']+'.json')).exists())

    def test_metadata_signature_catches_same_size_rewrite_during_backup(self):
        # Content is not hashed; archive() waits >1 timestamp tick before borg reads, so any later
        # write moves ctime even when size and mtime are forced back.
        p=self.root/'work';p.mkdir();(p/'f').write_text('one')
        def borg(args,allow_warning=False):
            if args[0]=='extract':
                st=(p/'f').stat();(p/'f').write_text('two');os.utime(p/'f',ns=(st.st_atime_ns,st.st_mtime_ns))
            return listing(args) if args[0]=='list' else b''
        with patch.object(guard,'digest',side_effect=AssertionError('content hashed')),patch.object(self.g,'borg',side_effect=borg):
            with self.assertRaisesRegex(RuntimeError,'changed'):self.g.archive([p],'test',hash_content=False)

    def test_owned_file_borg_could_not_read_denies_removal(self):
        # borg create: rc=1 is accepted with shared sources, and an EIO on one file is just such a
        # warning; the file is left out of the archive while its metadata stays unchanged.
        own=self.root/'work';own.mkdir();(own/'f').write_text('one');(own/'lost').write_text('x')
        shared=self.root/'repo.git';shared.mkdir()
        for drop,ok in (((),True),(('lost',),False)):
            def borg(args,allow_warning=False):
                return listing(args,drop) if args[0]=='list' else b''
            with patch.object(self.g,'borg',side_effect=borg):
                if ok:self.g.archive([own],'test',[shared],verify_only=[own],hash_content=False)
                else:
                    with self.assertRaisesRegex(RuntimeError,'missing from the archive'):
                        self.g.archive([own],'test',[shared],verify_only=[own],hash_content=False)

    def test_listing_check_covers_size_type_and_the_registration(self):
        c,ws,common,admin=self.end_fixture();(ws/'f').write_text('data');(ws/'g').write_text('data')
        sig={str(ws):guard.signature(ws,False),str(admin):guard.signature(admin,False)}
        pats=['pp:'+str(ws).lstrip('/'),'pp:'+str(admin).lstrip('/')]
        good=[json.loads(l) for l in listing(['list','x',*pats]).splitlines()]
        def check(items):
            with patch.object(self.g,'borg',return_value='\n'.join(map(json.dumps,items)).encode()):
                self.g.require_listed('x',sig,pats)
        check(good)
        for broken in ([dict(i,size=1) if i['path'].endswith('/f') else i for i in good],
                       [dict(i,type='l') if i['path'].endswith('/f') else i for i in good],
                       [dict(i,healthy=False) if i['path'].endswith('/f') else i for i in good],
                       [i for i in good if not i['path'].endswith('/HEAD')]):
            with self.assertRaisesRegex(RuntimeError,'(missing from|differs in) the archive'):check(broken)
        # A later hardlink is listed with mode h... and size 0; its size is the source's.
        # borg lists the first link (here g) before the later ones.
        g=next(i for i in good if i['path'].endswith('/g'))
        hl=[i for i in good if i is not g]
        at=next(n for n,i in enumerate(hl) if i['path'].endswith('/f'))
        hl[at:at+1]=[g,dict(hl[at],mode='h'+hl[at]['mode'][1:],size=0,source=g['path'])]
        check(hl)
        with self.assertRaisesRegex(RuntimeError,'differs in the archive'):
            check([dict(i,source='elsewhere') if i['mode'].startswith('h') else i for i in hl])

    def test_listing_matches_non_utf8_names_as_borg_prints_them(self):
        # Python keeps an undecodable byte as a surrogate; borg's JSON shows it as '?'.
        root=str(self.root/'w');name='bad\udcff.txt'
        sig={root:[('w',0o40755,1,1,0,0,0,None),('w/'+name,0o100644,1,2,3,0,0,None)]}
        items=[dict(type='d',mode='drwxr-xr-x',path=root.lstrip('/'),healthy=True,source='',size=0),
               dict(type='-',mode='-rw-r--r--',path=root.lstrip('/')+'/bad?.txt',healthy=True,source='',size=3)]
        with patch.object(self.g,'borg',return_value='\n'.join(map(json.dumps,items)).encode()):
            self.g.require_listed('x',sig,['pp:'+root.lstrip('/')])
            sig[root].append(('w/bad\udcfe.txt',0o100644,1,3,3,0,0,None))  # maps to the same '?' name
            with self.assertRaisesRegex(RuntimeError,'non-UTF-8'):
                self.g.require_listed('x',sig,['pp:'+root.lstrip('/')])

    def test_worktree_registration_edge_cases(self):
        c,ws,common,admin=self.end_fixture()
        (ws/'.git').write_text('gitdir: ../../repo.git/worktrees/dev-x\n')  # relative to the worktree
        self.assertEqual(guard.worktree_admin_dirs([ws],[common/'worktrees']),[admin.resolve()])
        (ws/'.git').write_text(f'gitdir: {common}/worktrees/gone\n')        # legacy, pruned: nothing to delete
        self.assertEqual(guard.worktree_admin_dirs([ws],[common/'worktrees']),[])
        elsewhere=self.root/'other.git'/'worktrees'/'dev-x';elsewhere.mkdir(parents=True)
        (ws/'.git').write_text(f'gitdir: {elsewhere}\n')                     # would not be archived
        with self.assertRaisesRegex(RuntimeError,'not archived'):guard.worktree_admin_dirs([ws],[common/'worktrees'])
        (ws/'.git').write_text('garbage\n')
        with self.assertRaisesRegex(RuntimeError,'Unreadable'):guard.worktree_admin_dirs([ws],[common/'worktrees'])

    def test_proof_does_not_survive_a_restart_of_the_session(self):
        p=self.root/'work';p.mkdir();(p/'f').write_text('one')
        rec=dict(container_id='abc',name='x',started={'x':'t0'},signatures={str(p):guard.signature(p,False)},
                 repository=self.cfg['borg_repo'],verified_at=time.time(),checked_at=time.time())
        guard.atomic(self.g.state/'prepared'/'abc.json',rec)
        self.assertTrue(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}},fresh=300))
        # Started, written and stopped again inside the fresh window: the shortcut must not apply.
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t1'}},fresh=300))
        rec.pop('started');guard.atomic(self.g.state/'prepared'/'abc.json',rec)
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}},fresh=300))

    def test_proof_records_sidecar_start_and_rejects_a_restarted_sidecar(self):
        c,*_=self.end_fixture()
        result,_,_=self.run_prepare_end(c)
        self.assertEqual(result['started'],{'dev-x':'t0'})
        rec=dict(result,sidecar_id='side',started={'dev-x':'t0','dind-dev-x':'s0'});rec['checked_at']=time.time()
        guard.atomic(self.g.state/'prepared'/(c['Id']+'.json'),rec)
        for state,ok in (({'Running':False,'StartedAt':'s0'},True),({'Running':False,'StartedAt':'s1'},False),({'Running':True,'StartedAt':'s0'},False)):
            with patch.object(guard.subprocess,'run',return_value=SimpleNamespace(returncode=0,stdout=json.dumps([{'State':state}]).encode())):
                self.assertEqual(self.g.end_ready(c,fresh=300),ok,state)

    def test_end_never_hashes_content(self):
        c,ws,*_=self.end_fixture();(ws/'f').write_text('data')
        with patch.object(guard,'digest',side_effect=AssertionError('content hashed')):
            result,_,_=self.run_prepare_end(c,real_archive=True)
        self.assertTrue((self.g.state/'prepared'/(c['Id']+'.json')).exists())
        self.assertTrue(all(x[7] is None for x in result['signatures'][str(ws)] if x[0].endswith('/f')))

    def test_end_denied_when_session_started_during_backup(self):
        # Metadata signatures are only sound while no writer runs (owner decision 2026-11-23).
        for state in ({'Running':True,'StartedAt':'first'},{'Running':False,'StartedAt':'later'}):
            c,*_=self.end_fixture();c['State']['StartedAt']='first'
            with self.assertRaisesRegex(RuntimeError,'removal denied'):
                self.run_prepare_end(c,during=lambda:c['State'].update(state))
            self.assertFalse((self.g.state/'prepared'/(c['Id']+'.json')).exists())

    @unittest.skipUnless(Path('/proc').is_dir(), 'Linux procfs integration test')
    def test_reference_scan_detects_open_file(self):
        p=self.root/'open';p.write_text('x')
        proc=subprocess.Popen(['python3','-c','import sys,time; f=open(sys.argv[1]); print("ready",flush=True); time.sleep(15)',str(p)],stdout=subprocess.PIPE)
        try:
            proc.stdout.readline()
            self.assertTrue(guard.referenced(p))
        finally:proc.terminate();proc.wait();proc.stdout.close()

    def test_running_session_never_ready_for_removal(self):
        atomic=guard.atomic
        atomic(self.g.state/'prepared'/'abc.json',{'container_id':'abc','name':'x','started':{'x':'t0'},'signatures':{}})
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':True,'StartedAt':'t0'}}))

    def test_modified_stopped_session_invalidates_proof(self):
        p=self.root/'source';p.write_text('first')
        guard.atomic(self.g.state/'prepared'/'abc.json',dict(container_id='abc',name='x',started={'x':'t0'},signatures={str(p):guard.signature(p)},repository=self.cfg['borg_repo'],verified_at=time.time()))
        self.assertTrue(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}))
        p.write_text('changed')
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}))

    def test_unknown_or_active_owner_not_swept(self):
        p=self.root/'_sessions'/'dev-owner'/'copy';p.mkdir(parents=True);(p/'unique').write_text('keep')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[{'name':'dev-owner'}]})
        guard.atomic(self.g.state/'registry.json',{'x':{'session':'dev-owner','path':str(p),'released_at':1}})
        with patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue((p/'unique').exists())

    def git(self, p, text):
        # `.git` older than any release: a worktree created before it was released.
        (p/'.git').write_text(text);os.utime(p/'.git',(0,0))

    def released(self, *names, session='dev-owner', released_at=1):
        owner=self.root/'_sessions'/session
        out={}
        for n in names:
            p=owner/'.worktrees'/n;p.mkdir(parents=True);(p/'file').write_text(n)
            out[n]=p
        guard.atomic(self.g.state/'registry.json',{n:{'session':session,'path':str(p),'released_at':released_at} for n,p in out.items()})
        return out

    def test_broken_registration_is_archived_and_removed(self):
        # Agents run `git worktree prune` in their container, which unregisters the nested
        # worktrees of every other session. Those released copies used to stay on disk forever
        # ("not a git repository" -> review), ~500 GB on the devbox. Archive + rm them instead.
        bare=self.root/'fivem'/'repo.git';(bare/'worktrees').mkdir(parents=True);(bare/'objects').mkdir()
        w=self.released('broken')['broken']
        self.git(w,f'gitdir: {bare}/worktrees/broken\n')   # admin dir pruned
        other=bare/'worktrees'/'other';other.mkdir();(other/'gitdir').write_text('/workspace/.worktrees/other/.git\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        archived=[]
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            archived.append([str(x) for x in paths]);return 'arch',{str(x):guard.signature(x) for x in paths}
        with patch.object(guard,'run',side_effect=RuntimeError('fatal: not a git repository')), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertEqual(archived,[[str(w)]])
        self.assertFalse(w.exists())
        self.assertTrue(other.exists(), 'registrations of other worktrees stay')
        self.assertEqual(guard.read(self.g.state/'registry.json')['broken']['archive'],'arch')

    def container_worktrees(self):
        """Two sessions that each added /workspace/.worktrees/w: git names their registrations w and w1."""
        git=lambda *a,cwd:subprocess.run(['git','-c','user.name=t','-c','user.email=t@t','-c','init.defaultBranch=main',*a],cwd=cwd,check=True,capture_output=True)
        src=self.root/'src';src.mkdir();git('init',cwd=src);(src/'a').write_text('a')
        git('add','.',cwd=src);git('commit','-m','a',cwd=src)
        bare=self.root/'fivem'/'repo.git';git('clone','--bare',str(src),str(bare),cwd=self.root)
        owners=[self.root/'_sessions'/n for n in ('dev-owner','dev-other')]
        for o in owners:git('worktree','add','--detach',str(o/'.worktrees'/'w'),cwd=bare)
        for name in ('w','w1'):(bare/'worktrees'/name/'gitdir').write_text('/workspace/.worktrees/w/.git\n')
        self.agent_owned()
        return bare,owners

    def test_worktree_registered_from_the_container_is_removed(self):
        # A worktree added inside the container is registered as /workspace/...; the host path
        # never matched it, so `worktree remove` failed with "is not a working tree" and
        # released worktrees (192 GB) stayed on disk.
        bare,(owner,other)=self.container_worktrees()
        self.g.remove_worktree(owner/'.worktrees'/'w',owner)
        self.assertFalse((owner/'.worktrees'/'w').exists());self.assertFalse((bare/'worktrees'/'w').exists())
        self.assertEqual((bare/'worktrees'/'w1'/'gitdir').read_text(),'/workspace/.worktrees/w/.git\n',
                         'the other session keeps its registration')
        self.assertTrue((other/'.worktrees'/'w'/'a').exists())

    def test_registration_of_another_session_is_never_taken_over(self):
        # The agent controls `.git`: pointed at the other session's registration, removing it
        # would also unregister that session's live worktree.
        bare,(owner,other)=self.container_worktrees()
        w=owner/'.worktrees'/'w';(w/'.git').write_text(f'gitdir: {bare}/worktrees/w1\n')
        with self.assertRaises(RuntimeError):self.g.remove_worktree(w,owner)
        self.assertTrue(w.exists())
        self.assertEqual((bare/'worktrees'/'w1'/'gitdir').read_text(),'/workspace/.worktrees/w/.git\n')

    def test_unregistered_removal_drops_only_its_own_registration(self):
        bare,(owner,other)=self.container_worktrees()
        self.g.remove_unregistered(owner/'.worktrees'/'w',owner)
        self.assertFalse((owner/'.worktrees'/'w').exists());self.assertFalse((bare/'worktrees'/'w').exists())
        self.assertTrue((bare/'worktrees'/'w1').exists(),'the other session keeps its registration')

    def test_unregistered_removal_never_takes_another_sessions_registration(self):
        bare,(owner,other)=self.container_worktrees()
        w=owner/'.worktrees'/'w';(w/'.git').write_text(f'gitdir: {bare}/worktrees/w1\n')
        self.g.remove_unregistered(w,owner)
        self.assertFalse(w.exists())
        self.assertTrue((bare/'worktrees'/'w1').exists(),"the other session's live worktree stays registered")

    def idle_worktree(self, hours_idle=13):
        """A clean worktree whose HEAD is on the remote, in session dev-owner, last touched hours_idle ago."""
        git=lambda *a,cwd:subprocess.run(['git','-c','user.name=t','-c','user.email=t@t','-c','init.defaultBranch=main',*a],cwd=cwd,check=True,capture_output=True)
        remote=self.root/'remote.git';git('init','--bare',str(remote),cwd=self.root)
        repo=self.root/'repo';git('clone',str(remote),str(repo),cwd=self.root);(repo/'a').write_text('a')
        git('add','.',cwd=repo);git('commit','-m','a',cwd=repo);git('push','origin','HEAD',cwd=repo)
        w=self.root/'_sessions'/'dev-owner'/'.worktrees'/'w';git('worktree','add','--detach',str(w),cwd=repo)
        old=time.time()-hours_idle*3600
        for f in [w,w/'.git',*(repo/'.git'/'worktrees'/'w').rglob('*')]:os.utime(f,(old,old))
        registry={'dev-owner:'+str(w):dict(session='dev-owner',path=str(w),kind='discovered-review')}
        guard.atomic(self.g.state/'registry.json',registry)
        self.agent_owned()
        return w,registry

    def test_idle_clean_worktree_is_released(self):
        # Agents rarely release their worktrees: 45 clean, pushed ones (~180 GB) sat untouched
        # for four days and the disk filled up.
        w,registry=self.idle_worktree()
        with patch.object(guard,'referenced',return_value=False):self.g.release_idle(registry,[])
        e=guard.read(self.g.state/'registry.json')['dev-owner:'+str(w)]
        self.assertTrue(e['auto_released'])
        self.assertLess(e['released_at'],time.time()-self.g.c['release_grace_hours']*3600,'removed by this sweep, no extra grace')
        self.assertEqual(registry['dev-owner:'+str(w)]['released_at'],e['released_at'],'the running sweep sees it too')

    def test_busy_or_unfinished_worktree_is_not_released(self):
        cases={'recent git activity':dict(hours=1),'process inside':dict(ref=True),
               'uncommitted file':dict(dirty=True),'mounted':dict(mounted=True),
               'lock with a reason':dict(admin=('locked','Active work; preserve')),
               'paused rebase':dict(admin=('rebase-merge',None)),
               'worktree-only ref':dict(admin=('refs/bisect','')),}
        for why,c in cases.items():
            with self.subTest(why):
                self.tearDown();self.setUp()
                w,registry=self.idle_worktree(c.get('hours',13))
                if c.get('dirty'):(w/'new').write_text('work')
                if c.get('admin'):
                    name,text=c['admin'];f=self.root/'repo'/'.git'/'worktrees'/'w'/name
                    if text is None:f.mkdir()
                    elif text=='':f.mkdir(parents=True);(f/'bad').write_text('0'*40)
                    else:f.write_text(text)
                with patch.object(guard,'referenced',return_value=c.get('ref',False)):
                    self.g.release_idle(registry,[str(w)] if c.get('mounted') else [])
                self.assertNotIn('released_at',guard.read(self.g.state/'registry.json')['dev-owner:'+str(w)])

    def test_default_lock_does_not_keep_an_idle_worktree(self):
        w,registry=self.idle_worktree()
        (self.root/'repo'/'.git'/'worktrees'/'w'/'locked').write_text('added with --lock\n')
        with patch.object(guard,'referenced',return_value=False):self.g.release_idle(registry,[])
        self.assertTrue(guard.read(self.g.state/'registry.json')['dev-owner:'+str(w)]['auto_released'])

    def test_sweep_removes_an_idle_clean_worktree(self):
        w,registry=self.idle_worktree()
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[{'name':'dev-owner'}]})
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'archive',side_effect=AssertionError('in Git: no archive')):
            self.g.sweep()
        self.assertFalse(w.exists())
        self.assertIn('removed_at',guard.read(self.g.state/'registry.json')['dev-owner:'+str(w)])

    def test_auto_released_worktree_used_again_is_never_archived(self):
        # Its agent came back: an auto-release must not turn into archive + removal under it.
        w,registry=self.idle_worktree()
        with patch.object(guard,'referenced',return_value=False):self.g.release_idle(registry,[])
        (w/'new').write_text('work')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[{'name':'dev-owner'}]})
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue((w/'new').exists())
        e=guard.read(self.g.state/'registry.json')['dev-owner:'+str(w)]
        self.assertNotIn('released_at',e);self.assertNotIn('auto_released',e)

    def test_idle_check_does_not_touch_the_index(self):
        # `git status` refreshes the index; the check itself must not look like activity.
        w,registry=self.idle_worktree()
        index=self.root/'repo'/'.git'/'worktrees'/'w'/'index';before=index.stat().st_mtime
        (w/'a').touch()   # stat change git status would write back
        self.g.in_git(w)
        self.assertEqual(index.stat().st_mtime,before)

    def test_other_git_failure_is_kept_for_review(self):
        bare=self.root/'fivem'/'repo.git';(bare/'worktrees'/'w').mkdir(parents=True);(bare/'objects').mkdir()
        w=self.released('w')['w'];self.git(w,f'gitdir: {bare}/worktrees/w\n')   # registered, git just failed
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        with patch.object(guard,'run',side_effect=RuntimeError('timeout')), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue(w.exists())
        self.assertTrue(any(c['path']==str(w) for c in guard.read(self.g.state/'review.json')['candidates']))

    def test_recreated_path_is_no_longer_released(self):
        control=self.root/'control';events=control/'storage-events';events.mkdir(parents=True)
        guard.atomic(self.g.state/'registry.json',{'dev-a:/srv/x':{'session':'dev-a','path':'/srv/x','released_at':1,'removed_at':2,'archive':'a'}})
        (events/'1.json').write_text(json.dumps(dict(kind='created',time=3.0,session='dev-a',path='/srv/x')))
        with patch.object(guard,'beneath',return_value=True):
            self.g.collect_events([dict(name='dev-a',control=str(control))])
        e=guard.read(self.g.state/'registry.json')['dev-a:/srv/x']
        self.assertNotIn('released_at',e);self.assertNotIn('removed_at',e)
        # A late-read release of the OLD copy (older timestamp) must not mark the new one.
        (events/'2.json').write_text(json.dumps(dict(kind='release',time=1.5,session='dev-a',path='/srv/x')))
        with patch.object(guard,'beneath',return_value=True):
            self.g.collect_events([dict(name='dev-a',control=str(control))])
        self.assertNotIn('released_at',guard.read(self.g.state/'registry.json')['dev-a:/srv/x'])

    def test_worktree_recreated_outside_the_shim_is_kept(self):
        w=self.released('w',released_at=time.time()-7200)['w'];(w/'.git').write_text('gitdir: x\n')   # fresh .git
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue(w.exists())

    def test_released_worktrees_share_one_archive(self):
        ws=self.released('a','b','c')
        for p in ws.values():self.git(p,'gitdir: x\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        calls=[];archived=[]
        def fake_run(args,*a,**k):
            calls.append([str(x) for x in args])
            if 'remove' in calls[-1]:shutil.rmtree(calls[-1][-1])
            return (str(self.root/'repo.git')+'\n').encode()
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            archived.append(sorted(map(str,paths)));return 'arch',{str(x):guard.signature(x) for x in paths}
        with patch.object(guard,'run',side_effect=fake_run), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertEqual(archived,[sorted(map(str,ws.values()))])
        removes=[c for c in calls if 'remove' in c]
        self.assertEqual(len(removes),3)
        self.assertTrue(all(c.count('--force')==2 for c in removes), 'locked agent worktrees too')
        self.assertTrue(all('removed_at' in e for e in guard.read(self.g.state/'registry.json').values()))

    def test_clean_pushed_worktree_is_removed_without_archive(self):
        # Archiving ~13 GB checkouts whose content is already on the remote took the sweep past
        # its 4 h limit every run, so nothing was ever removed and the disk filled up.
        ws=self.released('pushed','local')
        for p in ws.values():self.git(p,'gitdir: x\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        archived=[];removed=[]
        def fake_run(args,*a,**k):
            args=[str(x) for x in args]
            if 'remove' in args:removed.append(args[-1]);shutil.rmtree(args[-1])
            return (str(self.root/'repo.git')+'\n').encode()
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            archived.append(sorted(map(str,paths)));return 'arch',{str(x):guard.signature(x) for x in paths}
        with patch.object(guard,'run',side_effect=fake_run), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'in_git',side_effect=lambda p:p.name=='pushed'), \
             patch.object(self.g,'pin_history',return_value=0), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertEqual(archived,[[str(ws['local'])]])
        self.assertEqual(removed[0],str(ws['pushed']),'clean copies go first, before any archive')
        reg=guard.read(self.g.state/'registry.json')
        self.assertIsNone(reg['pushed']['archive']);self.assertEqual(reg['local']['archive'],'arch')

    def test_clean_worktree_used_meanwhile_is_kept(self):
        w=self.released('w')['w'];self.git(w,'gitdir: x\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        checks=iter([True,False])   # dirty by the time it is about to be removed
        with patch.object(guard,'run',return_value=(str(self.root/'repo.git')+'\n').encode()), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'in_git',side_effect=lambda p:next(checks)), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue(w.exists())
        self.assertNotIn('removed_at',guard.read(self.g.state/'registry.json')['w'])

    def test_in_git_requires_clean_tree_pushed_head_and_only_generated_ignores(self):
        git=lambda *a,cwd:subprocess.run(['git','-c','user.name=t','-c','user.email=t@t','-c','init.defaultBranch=main',*a],cwd=cwd,check=True,capture_output=True)
        remote=self.root/'remote.git';git('init','--bare',str(remote),cwd=self.root)
        repo=self.root/'repo';git('clone',str(remote),str(repo),cwd=self.root)
        (repo/'.gitignore').write_text('__pycache__/\n.env\n');(repo/'a').write_text('a')
        git('add','.',cwd=repo);git('commit','-m','a',cwd=repo);git('push','origin','HEAD',cwd=repo)
        w=self.root/'wt';git('worktree','add','--detach',str(w),cwd=repo)
        self.agent_owned()
        self.assertTrue(self.g.in_git(w))
        (w/'__pycache__').mkdir();(w/'__pycache__'/'x.pyc').write_text('x')
        self.assertTrue(self.g.in_git(w),'regenerable ignored output is not work')
        (w/'.env').write_text('SECRET=1')
        self.assertFalse(self.g.in_git(w),'ignored local config exists nowhere else');(w/'.env').unlink()
        (w/'build').mkdir();(w/'build'/'.env').write_text('SECRET=1')
        self.assertFalse(self.g.in_git(w),'a secret inside an output-named dir is still a secret');shutil.rmtree(w/'build')
        git('update-index','--skip-worktree','a',cwd=w);(w/'a').write_text('hidden')
        self.assertFalse(self.g.in_git(w),'edits hidden by skip-worktree')
        git('update-index','--no-skip-worktree','a',cwd=w);git('checkout','a',cwd=w)
        self.assertTrue(self.g.in_git(w))
        git('sparse-checkout','set','--no-cone','/*','!/a',cwd=w)
        self.assertFalse((w/'a').exists())
        self.assertTrue(self.g.in_git(w),'a file a sparse checkout left out holds no work')
        git('sparse-checkout','disable',cwd=w)
        (w/'new').write_text('n')
        self.assertFalse(self.g.in_git(w),'untracked file');(w/'new').unlink()
        (w/'a').write_text('changed')
        self.assertFalse(self.g.in_git(w),'modified file')
        git('commit','-am','local',cwd=w)
        self.assertFalse(self.g.in_git(w),'commit not on any remote')
        (w/'b').write_text('b');git('add','b',cwd=w);git('commit','-m','detached work',cwd=w)
        left=subprocess.run(['git','rev-parse','HEAD'],cwd=w,capture_output=True,text=True).stdout.strip()
        git('checkout','--detach','origin/main',cwd=w)
        self.assertTrue(self.g.in_git(w),'files are all in Git; history is pinned separately')
        self.agent_owned()  # the test's own git ran as root since
        self.assertEqual(self.g.pin_history(w),2,'both commits left behind exist only in the reflog')
        pinned=subprocess.run(['git','for-each-ref','--format=%(objectname)','refs/devbox/released/'],cwd=repo,capture_output=True,text=True).stdout.split()
        self.assertIn(left,pinned)
        git('worktree','remove',str(w),cwd=repo);git('gc','--prune=now',cwd=repo)
        git('cat-file','-e',left,cwd=repo)
        pins=lambda:subprocess.run(['git','for-each-ref','--format=%(objectname)','refs/devbox/released/'],cwd=repo,capture_output=True,text=True).stdout.split()
        git('branch','keep',left,cwd=repo)
        self.agent_owned()  # the test's own git ran as root since
        self.assertEqual(self.g.expire_pins(repo),2,'a branch now holds both (the second is its parent)')
        self.assertEqual(pins(),[])
        git('update-ref','refs/devbox/released/x',left,cwd=repo);git('branch','-D','keep',cwd=repo)
        self.agent_owned()  # the test's own git ran as root since
        self.assertEqual(self.g.expire_pins(repo),0,'unreachable and recent: kept')
        self.g.c['released_pin_days']=-1
        self.assertEqual(self.g.expire_pins(repo),1,'older than the limit')
        self.assertEqual(pins(),[])

    def test_archive_batches_persist_progress_and_stop_at_budget(self):
        self.g.c.update(sweep_batch_size=2,sweep_budget_seconds=0)
        ws=self.released('a','b','c')
        for p in ws.values():self.git(p,'gitdir: x\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        archived=[]
        def fake_run(args,*a,**k):
            args=[str(x) for x in args]
            if 'remove' in args:shutil.rmtree(args[-1])
            return (str(self.root/'repo.git')+'\n').encode()
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            archived.append(len(paths));return 'arch',{str(x):guard.signature(x) for x in paths}
        with patch.object(guard,'run',side_effect=fake_run), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'in_git',return_value=False), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'notify') as notify, \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertEqual(archived,[2],'one batch always runs, no new batch past the budget')
        reg=guard.read(self.g.state/'registry.json')
        self.assertEqual(sum('removed_at' in e for e in reg.values()),2)
        self.assertEqual(notify.call_args.args[0],'sweep-backlog')
        self.g.c.update(sweep_budget_seconds=3600)
        with patch.object(guard,'run',side_effect=fake_run), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'in_git',return_value=False), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertEqual(archived,[2,1],'the next run continues with the rest')

    def test_worktree_changed_during_archive_is_kept(self):
        ws=self.released('a','b')
        for p in ws.values():self.git(p,'gitdir: x\n')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            self.assertFalse(require_stable)
            sigs={str(x):guard.signature(x) for x in paths}
            (ws['a']/'file').write_text('new work')
            return 'arch',sigs
        def fake_run(args,*a,**k):
            if 'remove' in args:shutil.rmtree(args[-1])
            return (str(self.root/'repo.git')+'\n').encode()
        with patch.object(guard,'run',side_effect=fake_run), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertTrue(ws['a'].exists());self.assertFalse(ws['b'].exists())

    def test_live_owner_grace_is_one_hour(self):
        ws=self.released('old','fresh',session='dev-live',released_at=time.time()-7200)
        for w in ws.values():self.git(w,'gitdir: x\n')
        reg=guard.read(self.g.state/'registry.json');reg['fresh']['released_at']=time.time()-600
        guard.atomic(self.g.state/'registry.json',reg)
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[{'name':'dev-live'}]})
        seen=[]
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            seen.extend(map(str,paths));raise RuntimeError('stop here')
        with patch.object(guard,'run',return_value=(str(self.root/'repo.git')+'\n').encode()), \
             patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'git_storage',return_value=[]), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertIn(str(ws['old']),seen);self.assertNotIn(str(ws['fresh']),seen)

    def test_disk_pressure_starts_the_sweep_with_cooldown(self):
        full={'time':time.time(),'used_bytes':90,'available_bytes':10,'percent':90}
        with patch.object(self.g,'disk',return_value=full),patch.object(self.g,'publish'),patch.object(self.g,'notify'), \
             patch.object(guard.subprocess,'run',return_value=SimpleNamespace(returncode=0,stderr=b'')) as run:
            self.g.sample();self.g.sample()
        starts=[c for c in run.call_args_list if 'devbox-storage-maintenance.service' in c.args[0]]
        self.assertEqual(len(starts),1)

    def test_failed_sweep_start_retries_next_sample(self):
        full={'time':time.time(),'used_bytes':90,'available_bytes':10,'percent':90}
        with patch.object(self.g,'disk',return_value=full),patch.object(self.g,'publish'),patch.object(self.g,'notify'), \
             patch.object(guard.subprocess,'run',return_value=SimpleNamespace(returncode=1,stderr=b'nope')) as run:
            self.g.sample();self.g.sample()
        self.assertEqual(len(run.call_args_list),2)

    def test_no_sweep_without_pressure(self):
        ok={'time':time.time(),'used_bytes':10,'available_bytes':10**15,'percent':10}
        with patch.object(self.g,'disk',return_value=ok),patch.object(self.g,'publish'),patch.object(self.g,'notify'), \
             patch.object(guard.subprocess,'run') as run:
            self.g.sample()
        self.assertFalse(run.called)

    def test_checkout_slots_limit_parallel_worktree_adds_per_repository(self):
        # Five parallel 13 GB `worktree add` saturated the disk and devd hung for 12 minutes.
        repo=self.root/'repo';subprocess.run(['git','init','-q',str(repo)],check=True)
        held=[client.checkout_slot(['-C',str(repo)],slots=2,wait=0) for _ in range(2)]
        self.assertTrue(all(held))
        with self.assertRaises(TimeoutError):
            client.checkout_slot(['-C',str(repo)],slots=2,wait=0)
        held[0].close()
        self.assertIsNotNone(client.checkout_slot(['-C',str(repo)],slots=2,wait=0),'a freed slot is reused')

    def test_checkout_slot_never_follows_a_link_another_session_planted(self):
        # DEVBOX-182 bind-mounts the slot dir into every session of the repository.
        repo=self.root/'repo';subprocess.run(['git','init','-q',str(repo)],check=True)
        victim=self.root/'victim';victim.write_text('keep\n')
        (repo/'.git'/'devbox-checkout-slots').mkdir();(repo/'.git'/'devbox-checkout-slots'/'0.lock').symlink_to(victim)
        with patch('sys.stderr'):
            self.assertIsNone(client.checkout_slot(['-C',str(repo)],slots=1,wait=0))
        self.assertEqual(victim.read_text(),'keep\n')

    def test_checkout_slot_does_not_hang_on_a_planted_fifo(self):
        repo=self.root/'repo';subprocess.run(['git','init','-q',str(repo)],check=True)
        (repo/'.git'/'devbox-checkout-slots').mkdir();os.mkfifo(repo/'.git'/'devbox-checkout-slots'/'0.lock')
        with patch('sys.stderr'):
            self.assertIsNone(client.checkout_slot(['-C',str(repo)],slots=1,wait=0))

    def test_worktree_add_is_sparse_when_the_repository_asks_for_it(self):
        git=lambda *a,cwd:subprocess.run(['git','-c','user.name=t','-c','user.email=t@t','-c','init.defaultBranch=main',*a],cwd=cwd,check=True,capture_output=True)
        src=self.root/'src';src.mkdir();git('init',cwd=src)
        (src/'props').mkdir();(src/'props'/'big.bin').write_text('x');(src/'code.lua').write_text('c')
        git('add','.',cwd=src);git('commit','-m','a',cwd=src)
        bare=self.root/'r.git';git('clone','--bare',str(src),str(bare),cwd=self.root)
        git('update-ref','refs/remotes/origin/main','main',cwd=bare)  # HEAD is pushed
        main=self.root/'main';git('worktree','add',str(main),'main',cwd=bare)
        add=lambda path,**env:subprocess.run([sys.executable,str(Path(client.__file__)),'git','-C',str(main),'worktree','add','--detach',str(path)],
                                             env={**os.environ,'DEVBOX_STORAGE_STATE':str(self.root/'none.json'),**env},capture_output=True,text=True)
        r=add(self.root/'full');self.assertEqual(r.returncode,0,r.stderr)
        self.assertTrue((self.root/'full'/'props'/'big.bin').exists(),'no pattern file: full checkout')
        (bare/'devbox-sparse-checkout').write_text('# assets\n/*\n!/props/\n')
        r=add(self.root/'sparse');self.assertEqual(r.returncode,0,r.stderr)
        self.assertTrue((self.root/'sparse'/'code.lua').exists())
        self.assertFalse((self.root/'sparse'/'props').exists())
        self.assertIn('sparse-checkout disable',r.stderr)
        self.assertEqual(subprocess.run(['git','status','--porcelain'],cwd=self.root/'sparse',capture_output=True,text=True).stdout,'')
        self.agent_owned()
        self.assertTrue(self.g.in_git(self.root/'sparse'),'the fast sweep accepts it')
        self.assertTrue((main/'props'/'big.bin').exists(),'other worktrees keep their files')
        r=add(self.root/'optout',DEVBOX_FULL_CHECKOUT='1');self.assertEqual(r.returncode,0,r.stderr)
        self.assertTrue((self.root/'optout'/'props'/'big.bin').exists())
        shutil.rmtree(self.root/'sparse')  # a stale registration, as prune is refused in sessions
        r=subprocess.run([sys.executable,str(Path(client.__file__)),'git','-C',str(main),'worktree','add','-f','--detach','../sparse'],
                         env={**os.environ,'DEVBOX_STORAGE_STATE':str(self.root/'none.json')},capture_output=True,text=True)
        self.assertEqual(r.returncode,0,r.stderr)
        self.assertTrue((self.root/'sparse'/'code.lua').exists(),'a reused registration is filled too')
        self.assertEqual(subprocess.run(['git','status','--porcelain'],cwd=self.root/'sparse',capture_output=True,text=True).stdout,'')

    def test_worktree_add_path_from_argv(self):
        base=Path('/w')
        for rest,want in ((['worktree','add','p'],'/w/p'),(['worktree','add','-b','x','p','main'],'/w/p'),
                          (['worktree','add','-f','--detach','-q','/abs/p'],'/abs/p'),(['worktree','add','--reason','r','--lock','p'],'/w/p'),
                          (['worktree','add','--','-p'],'/w/-p'),(['worktree','add','-b','x'],None)):
            self.assertEqual(client.worktree_add_path(rest,base),want,rest)

    def test_lost_worktree_registration_is_detected(self):
        ws=self.root/'ws';ws.mkdir();reg=self.root/'repo.git'/'worktrees'/'ws';reg.mkdir(parents=True)
        (ws/'.git').write_text(f'gitdir: {reg}\n')
        self.assertFalse(guard.lost_registration(ws))
        reg.rmdir()
        self.assertTrue(guard.lost_registration(ws))
        (ws/'.git').unlink();(ws/'.git').mkdir()
        self.assertFalse(guard.lost_registration(ws),'a plain clone has a .git directory')
        self.assertFalse(guard.lost_registration(self.root/'missing'))

    def test_checkout_slot_outside_a_repository_is_left_to_git(self):
        self.assertIsNone(client.checkout_slot(['-C',str(self.root)],slots=2,wait=0))

    def test_checkout_slots_are_published_to_sessions(self):
        control=self.root/'var'/'lib'/'devd'/'s';control.mkdir(parents=True)
        self.g.c['checkout_slots']=3
        with patch.object(guard,'beneath',return_value=True):
            self.g.publish([dict(name='dev-a',control=str(control),bytes=0,measured_at=1)],dict(percent=1,available_bytes=10**15))
        self.assertEqual(guard.read(control/'storage-state.json')['checkout_slots'],3)

    def test_worktree_prune_is_refused_inside_sessions(self):
        with patch.dict(os.environ,{'DEVD_SESSION_ID':'dev-a'}):
            self.assertTrue(client.shared_prune('git',['-C','/workspace','worktree','prune']))
            self.assertFalse(client.shared_prune('git',['worktree','remove','x']))
        with patch.dict(os.environ,{k:v for k,v in os.environ.items() if k!='DEVD_SESSION_ID'},clear=True):
            self.assertFalse(client.shared_prune('git',['worktree','prune']))

    def orphan(self, name, age=7200):
        bare=self.root/'fivem'/'repo.git';(bare/'objects').mkdir(parents=True,exist_ok=True)
        d=self.root/'_sessions'/name;(d/'.worktrees'/'x').mkdir(parents=True);(d/'file').write_text('work')
        (d/'.git').write_text(f'gitdir: {bare}/worktrees/{name}\n')
        admin=bare/'worktrees'/name;admin.mkdir(parents=True);(admin/'gitdir').write_text(f'{d}/.git\n');(admin/'locked').write_text('')
        old=time.time()-age
        for x in (d,d/'.git'):os.utime(x,(old,old))
        return d,admin

    def run_orphan_sweep(self, live=(), containers=(), archived=None):
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        guard.atomic(self.g.state/'containers.json',[{'Id':'x','Name':'/'+n,'Mounts':[],'State':{}} for n in containers])
        guard.atomic(self.g.state/'registry.json',{})
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            if archived is not None:archived.extend(map(str,paths))
            return 'arch',{str(Path(x).resolve()):guard.signature(Path(x).resolve()) for x in paths}
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'devd_sessions',return_value=set(live)), \
             patch.object(self.g,'container_exists',side_effect=lambda n:n in containers), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()

    def test_orphan_with_an_unreadable_worktree_pointer_is_kept(self):
        # Its registration cannot be located, so nothing proves it is in the archive.
        d,admin=self.orphan('dev-p-r-4');(d/'.git').write_text('garbage\n')
        old=time.time()-7200
        for x in (d,d/'.git'):os.utime(x,(old,old))
        self.run_orphan_sweep()
        self.assertTrue(d.exists());self.assertTrue(admin.exists())
        log=(self.g.state/'actions.jsonl').read_text() if (self.g.state/'actions.jsonl').exists() else ''
        self.assertIn('worktree-pointer-unreadable',log)

    def test_admin_dir_reads_a_relative_gitdir_and_strictly_rejects_garbage(self):
        d,admin=self.orphan('dev-p-r-5')
        (d/'.git').write_text('gitdir: ../../fivem/repo.git/worktrees/dev-p-r-5\n')
        self.assertEqual(self.g.admin_dir(d,d).resolve(),admin.resolve())
        (d/'.git').write_text('garbage\n')
        self.assertIsNone(self.g.admin_dir(d,d))
        with self.assertRaisesRegex(RuntimeError,'Unreadable worktree pointer'):self.g.admin_dir(d,d,strict=True)

    def test_orphan_session_dir_is_archived_and_removed_with_its_registration(self):
        # Ended sessions whose workspace devd retained (or a failed start) stayed on disk forever,
        # and a leftover LOCKED registration then broke a new session with the same name.
        d,admin=self.orphan('dev-p-r-3')
        archived=[]
        self.run_orphan_sweep(archived=archived)
        self.assertEqual(archived,[str(d)])
        self.assertFalse(d.exists());self.assertFalse(admin.exists())

    def own_bare(self, name, age=7200):
        # DEVBOX-182: a session's own bare clone next to its worktree, objects borrowed from the repo's.
        b=self.root/'_sessions'/(name+'.git');(b/'objects'/'info').mkdir(parents=True);(b/'refs').mkdir()
        (b/'HEAD').write_text('ref: refs/heads/main\n')
        (b/'objects'/'info'/'alternates').write_text(str(self.root/'fivem'/'repo.git'/'objects')+'\n')
        old=time.time()-age
        os.utime(b,(old,old))
        return b

    def test_own_bare_of_a_live_session_is_kept(self):
        b=self.own_bare('dev-p-r-10');c=self.own_bare('dev-p-r-11')
        self.run_orphan_sweep(live=['dev-p-r-10'],containers=['dev-p-r-11'])
        self.assertTrue(b.exists());self.assertTrue(c.exists())

    def test_own_bare_waits_for_its_worktree_to_go_first(self):
        # The worktree's registration lives in the own bare: removing the bare first would break it.
        d,_=self.orphan('dev-p-r-12');b=self.own_bare('dev-p-r-12')
        archived=[]
        self.run_orphan_sweep(archived=archived)
        self.assertNotIn(str(b),archived);self.assertTrue(b.exists())

    def test_lone_own_bare_of_an_ended_session_is_archived_and_removed(self):
        b=self.own_bare('dev-p-r-13')
        archived=[]
        self.run_orphan_sweep(archived=archived)
        self.assertEqual(archived,[str(b)]);self.assertFalse(b.exists())

    def test_discover_counts_an_own_bare_as_its_sessions(self):
        w=self.root/'_sessions'/'dev-p-r-14';w.mkdir(parents=True);b=self.own_bare('dev-p-r-14')
        lone=self.own_bare('dev-p-r-15')
        self.g.discover([dict(name='dev-p-r-14',workspace=str(w))])
        keys=set(guard.read(self.g.state/'registry.json',{}))
        self.assertNotIn('unassigned:'+str(b),keys);self.assertIn('unassigned:'+str(lone),keys)

    def test_session_known_to_devd_or_with_container_is_kept(self):
        a,_=self.orphan('dev-p-r-4');b,_=self.orphan('dev-p-r-5')
        self.run_orphan_sweep(live=['dev-p-r-4'],containers=['dev-p-r-5'])
        self.assertTrue(a.exists());self.assertTrue(b.exists())

    def test_recent_session_dir_is_kept(self):
        # devd checks the worktree out before the container exists.
        d,_=self.orphan('dev-p-r-6',age=60)
        self.run_orphan_sweep()
        self.assertTrue(d.exists())

    def test_empty_devd_list_with_session_containers_removes_nothing(self):
        d,_=self.orphan('dev-p-r-8')
        self.run_orphan_sweep(live=(),containers=['dev-other-1'])
        self.assertTrue(d.exists())

    def test_detached_head_of_orphan_is_pinned_and_registration_archived(self):
        d,admin=self.orphan('dev-p-r-9')
        sha='a'*40;(admin/'HEAD').write_text(sha+'\n');(admin/'commondir').write_text('../..\n')
        archived=[];calls=[]
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        guard.atomic(self.g.state/'containers.json',[]);guard.atomic(self.g.state/'registry.json',{})
        regs={}
        def fake_archive(paths,kind,shared=(),require_stable=True,registrations=None):
            regs.update(registrations or {})
            archived.extend(map(str,shared));return 'arch',{str(Path(x).resolve()):guard.signature(Path(x).resolve()) for x in paths}
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'devd_sessions',return_value=set()), \
             patch.object(self.g,'container_exists',return_value=False), \
             patch.object(guard,'run',side_effect=lambda a,*x,**k:calls.append([str(v) for v in a]) or b''), \
             patch.object(self.g,'archive',side_effect=fake_archive):
            self.g.sweep()
        self.assertIn(str(admin),archived)
        self.assertEqual(regs,{d:admin},'the registration removal deletes is listing-checked with its session dir')
        self.assertTrue(any('update-ref' in c and 'refs/devbox/ended/dev-p-r-9' in c and sha in c for c in calls))
        self.assertFalse(d.exists())

    def test_session_claimed_during_archive_is_kept(self):
        d,_=self.orphan('dev-p-r-10')
        answers=iter([set(),{'dev-p-r-10'}])
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        guard.atomic(self.g.state/'containers.json',[]);guard.atomic(self.g.state/'registry.json',{})
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'devd_sessions',side_effect=lambda:next(answers)), \
             patch.object(self.g,'container_exists',return_value=False), \
             patch.object(self.g,'archive',side_effect=lambda paths,*a,**k:('arch',{str(Path(x).resolve()):guard.signature(Path(x).resolve()) for x in paths})):
            self.g.sweep()
        self.assertTrue(d.exists())

    def test_unreachable_devd_removes_no_session_dir(self):
        d,_=self.orphan('dev-p-r-7')
        guard.atomic(self.g.state/'inventory.json',{'time':time.time(),'sessions':[]})
        guard.atomic(self.g.state/'containers.json',[])
        with patch.object(guard,'referenced',return_value=False), \
             patch.object(self.g,'devd_sessions',side_effect=OSError('connection refused')), \
             patch.object(self.g,'archive',side_effect=AssertionError('must not archive')):
            self.g.sweep()
        self.assertTrue(d.exists())

    def test_sweep_fails_closed_when_inventory_stale(self):
        guard.atomic(self.g.state/'inventory.json',{'time':1,'sessions':[]})
        with self.assertRaisesRegex(RuntimeError,'Stale'):self.g.sweep()

    def test_disk_samples_keep_actual_growth_window(self):
        baseline={'time':time.time()-3600,'used_bytes':100,'available_bytes':1000000,'percent':1}
        guard.atomic(self.g.state/'disk-history.json',[baseline])
        with patch.object(self.g,'disk',return_value={'time':time.time(),'used_bytes':200,'available_bytes':1000000,'percent':1}),patch.object(self.g,'publish'),patch.object(self.g,'notify'),patch.object(self.g,'start_sweep'):
            s=self.g.sample()
        self.assertEqual(s['growth_bytes_24h'],100)
        self.assertAlmostEqual(s['growth_window_seconds'],3600,delta=2)

    def test_session_budget_override_does_not_block_current_work(self):
        self.g.c['session_limits']={'dev-big-repo':{'warn_gib':100,'block_gib':120}}
        row=dict(name='dev-big-repo',control='/var/lib/devd/sessions/test',bytes=82*guard.GIB,measured_at=time.time())
        disk=dict(percent=39,available_bytes=1000*guard.GIB)
        with patch.object(guard,'atomic') as save:self.g.publish([row],disk)
        self.assertFalse(save.call_args.args[1]['blocked'])
        row['name']='dev-normal'
        with patch.object(guard,'atomic') as save:self.g.publish([row],disk)
        self.assertTrue(save.call_args.args[1]['blocked'])

    def test_notifications_can_be_muted_during_deployment(self):
        self.g.c['notify_enabled']=False
        with patch.object(guard.urllib.request,'urlopen',side_effect=AssertionError('must not notify')):
            self.g.notify('test','deployment message')

    def history_batch(self, restored_content, mutate=False):
        p=(self.root/'history.jsonl').resolve();p.write_text('original preserved history')
        sig={str(p):guard.signature(p)}
        def extract(args,**kw):
            dest=Path(kw['cwd'])/str(p).lstrip('/')
            dest.parent.mkdir(parents=True)
            dest.write_text(restored_content)
            if mutate:p.write_text('changed while archived')
            return b''
        with patch.object(guard,'held_files',return_value=set()),patch.object(self.g,'archive',return_value=('test-archive',sig)),patch.object(guard,'run',side_effect=extract),patch.object(self.g,'disk',return_value={'available_bytes':1000*guard.GIB}):
            self.g.offload_histories([p])
        return p

    def test_history_only_removed_after_identical_full_restoration(self):
        p=self.history_batch('original preserved history')
        self.assertFalse(p.exists())

    def test_corrupted_history_restoration_preserves_original(self):
        with self.assertRaisesRegex(RuntimeError,'hash mismatch'):
            self.history_batch('corrupted restoration')
        self.assertEqual((self.root/'history.jsonl').read_text(),'original preserved history')

    def test_changed_history_after_archival_is_retained(self):
        p=self.history_batch('original preserved history',mutate=True)
        self.assertEqual(p.read_text(),'changed while archived')

    def test_clone_ownership_parser_does_not_record_auth_url(self):
        p=client.clone_destination(['clone','--branch','main','https://private-token@example.test/org/repo.git'],self.root)
        self.assertEqual(p,self.root.resolve()/'repo')
        self.assertNotIn('private-token',str(p))
        p=client.clone_destination(['clone','--depth','1','remote','custom'],self.root)
        self.assertEqual(p,self.root.resolve()/'custom')

    def test_post_creation_install_failure_does_not_orphan_session(self):
        g=Mock()
        g.publish.side_effect=RuntimeError('test install failure')
        c={'State':{'Running':True},'Mounts':[]}
        with patch.object(host,'load',return_value=g),patch.object(host,'gate'),patch.object(host,'inspect',return_value=c),patch.object(host.subprocess,'run',return_value=SimpleNamespace(returncode=0)),patch.object(host.sys,'argv',['docker','run','--name','dev-fixture','image']):
            self.assertEqual(host.main(),0)
        g.audit.assert_called()

    def test_new_session_asks_for_the_inventory_that_keeps_known_sizes(self):
        c={'State':{'Running':True},'Mounts':[]}
        with patch.object(host,'load',return_value=Mock()),patch.object(host,'gate'),patch.object(host,'inspect',return_value=c), \
             patch.object(host.subprocess,'run',return_value=SimpleNamespace(returncode=0)) as run, \
             patch.object(host.sys,'argv',['docker','run','--name','dev-fixture','image']):
            self.assertEqual(host.main(),0)
        started=[c.args[0][-1] for c in run.call_args_list if c.args[0][:2]==['systemctl','start']]
        self.assertEqual(started,['devbox-storage-inventory-new.service'])

    def preserve_with_unit(self,states,ready_after):
        """preserve() against a fake systemd: `states` are the unit's successive ActiveStates (the last repeats);
        the proof lands after `ready_after` inspections. Returns the systemd-run calls."""
        c={'Id':'0123456789abcdef','Name':'/dev-fixture','State':{'Running':False}}
        g=Mock()
        checks=[]
        g.end_ready.side_effect=lambda c,fresh=None:(fresh is None and (checks.append(1) or len(checks)>=ready_after))
        states=list(states);started=[]
        def fake_run(cmd,**k):
            if cmd[0]=='systemd-run':
                started.append(cmd);return SimpleNamespace(returncode=0,stdout='',stderr='')
            state=states.pop(0) if len(states)>1 else states[0]
            if cmd[:2]==['systemctl','show']:
                return SimpleNamespace(returncode=0,stdout=state+'\n',stderr='')
            if cmd[:2]==['systemctl','is-active']:  # as systemd answers it: 0 for "active" only
                return SimpleNamespace(returncode=0 if state=='active' else 3,stdout='',stderr='')
            raise AssertionError(cmd)
        with patch.object(host.subprocess,'run',side_effect=fake_run),patch.object(host,'inspect',return_value=c),patch.object(host.time,'sleep'):
            host.preserve(g,c)
        return started

    def test_preservation_already_activating_is_waited_for_not_started_again(self):
        # A oneshot prepare-end is "activating" for as long as it runs: a second systemd-run of its name would fail.
        self.assertEqual(self.preserve_with_unit(['activating'],ready_after=3),[])

    def test_preservation_is_started_once_and_waited_for_while_activating(self):
        started=self.preserve_with_unit(['inactive','activating'],ready_after=3)
        self.assertEqual(len(started),1)
        self.assertIn('devbox-storage-end-0123456789ab',started[0])

    def test_preservation_that_finished_between_checks_is_not_called_failed(self):
        # --collect: a finished unit is gone (inactive) by the time it is asked; its proof decides.
        # The first inspection sees no proof yet; the unit has finished by the time it is asked.
        self.assertEqual(len(self.preserve_with_unit(['inactive','inactive'],ready_after=2)),1)

    def test_failed_preservation_denies_removal(self):
        with self.assertRaisesRegex(RuntimeError,'Offsite preservation failed'):
            self.preserve_with_unit(['inactive','failed'],ready_after=99)

    def test_expired_or_other_repository_proof_denies_removal(self):
        proof=dict(container_id='abc',name='x',started={'x':'t0'},signatures={},repository='wrong-repository',verified_at=time.time())
        guard.atomic(self.g.state/'prepared'/'abc.json',proof)
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}))
        proof.update(repository=self.cfg['borg_repo'],verified_at=time.time()-4000)
        guard.atomic(self.g.state/'prepared'/'abc.json',proof)
        self.assertFalse(self.g.end_ready({'Id':'abc','State':{'Running':False,'StartedAt':'t0'}}))

    def test_legacy_git_registration_keeps_raw_data_without_guessing_head(self):
        workspace=self.root/'workspace';workspace.mkdir()
        common=self.root/'repo.git';(common/'objects').mkdir(parents=True)
        (common/'refs').mkdir()
        pointer='gitdir: '+str(common/'worktrees'/'missing')+'\n'
        (workspace/'.git').write_text(pointer)
        (workspace/'unique').write_text('preserve me')
        c={'Name':'/dev-fixture','Mounts':[{'Source':str(workspace),'Destination':'/workspace'},
                                         {'Source':str(common),'Destination':str(common)}]}
        with patch.object(guard,'run',side_effect=RuntimeError('missing legacy registration')):
            paths=self.g.managed_paths(c)
        self.assertIn(workspace,paths)
        self.assertIn(common/'objects',paths)
        self.assertEqual((workspace/'.git').read_text(),pointer)
        self.assertEqual((workspace/'unique').read_text(),'preserve me')


class BorgLines(unittest.TestCase):
    """borg_lines streams a real child process; `borg` is swapped for a Python one-liner."""
    def lines(self,code,consume=None):
        g=guard.Guard.__new__(guard.Guard);g.borg_env=lambda:dict(os.environ)
        real=subprocess.Popen
        def popen(args,**k):
            self.child=real([sys.executable,'-c',code],**k);return self.child
        with patch.object(guard.subprocess,'Popen',side_effect=popen):
            gen=g.borg_lines(['list','x'])
            return list(gen) if consume is None else consume(gen)

    def test_streams_every_line(self):
        self.assertEqual(self.lines('print("a");print("b")'),[b'a\n',b'b\n'])

    def test_failure_after_the_stream_raises(self):
        with self.assertRaisesRegex(RuntimeError,r'rc=2.*broken'):
            self.lines('import sys;print("a");sys.stderr.write("broken");sys.exit(2)')

    def test_abandoned_stream_kills_borg(self):
        def first(gen):
            line=next(gen);gen.close();return line
        self.assertEqual(self.lines('import time;print("a",flush=True);time.sleep(60)',first),b'a\n')
        self.assertIsNotNone(self.child.poll())

    def test_bad_line_raises(self):
        g=guard.Guard.__new__(guard.Guard)
        sig={'/r':[('r',0o100644,1,1,3,0,0,None)]}
        for out in (b'not json',b'{"path": "r"}'):
            g.borg_lines=lambda args,out=out:iter([out])
            with self.assertRaises((ValueError,KeyError)):g.require_listed('x',sig,['pp:r'])


class InspectExisting(unittest.TestCase):
    def proc(self,rc,out,err):
        return SimpleNamespace(returncode=rc,stdout=out,stderr=err)
    def test_container_removed_mid_inspect_is_skipped(self):
        out=json.dumps([{'Name':'/dev-a'}]).encode()
        with patch.object(guard.subprocess,'run',return_value=self.proc(1,out,b'error: no such object: ae136b0f4dba\nError: No such object: 9c4626378ffc\n')):
            self.assertEqual([c['Name'] for c in guard.inspect_existing(['a','ae136b0f4dba','9c4626378ffc'])],['/dev-a'])
    def test_other_inspect_errors_still_fail(self):
        with patch.object(guard.subprocess,'run',return_value=self.proc(1,b'','Cannot connect to the Docker daemon\n'.encode())):
            with self.assertRaises(RuntimeError):guard.inspect_existing(['a'])
    def test_no_ids_skips_docker(self):
        with patch.object(guard.subprocess,'run',side_effect=AssertionError('called')):
            self.assertEqual(guard.inspect_existing([]),[])
    def test_file_deleted_while_sizing_is_measured_again(self):
        race=b'Error response from daemon: snapshotter.Usage failed for 2f48: lstat /var/lib/containerd/x/fs/tmp/claude-cwd: no such file or directory\n'
        a,b={'Id':'aaaa1111','Name':'/dev-a'},{'Id':'bbbb2222','Name':'/dev-b'}
        calls=[]
        def run(args,**kw):
            calls.append(args[3:])
            return self.proc(1,json.dumps([a]).encode(),race) if len(calls)==1 else self.proc(0,json.dumps([b]).encode(),b'')
        with patch.object(guard.subprocess,'run',side_effect=run):
            self.assertEqual([c['Name'] for c in guard.inspect_existing(['aaaa','bbbb'])],['/dev-a','/dev-b'])
        self.assertEqual(calls,[['aaaa','bbbb'],['bbbb']])
    def test_size_that_keeps_failing_still_fails(self):
        race=b'Error response from daemon: snapshotter.Usage failed for 2f48: lstat /x: no such file or directory\n'
        with patch.object(guard.subprocess,'run',return_value=self.proc(1,b'[]',race)) as run:
            with self.assertRaises(RuntimeError):guard.inspect_existing(['aaaa'])
        self.assertEqual(run.call_count,3)


class DockerMaintenance(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        cfg=json.loads((HERE/'config.example.json').read_text())
        cfg.update(root=self.tmp.name,state_dir=self.tmp.name+'/state')
        self.g=guard.Guard(cfg)
    def tearDown(self):self.tmp.cleanup()
    def fake(self,running):
        def run(args,timeout=300,**kw):
            if args[1:2]==['ps']:return b'dind-dev-a\ndind-dev-b\n'
            if args[1:3]==['exec','dind-dev-a']:raise RuntimeError('docker exec failed (rc=1): container is not running')
            return b''
        def sub(args,**kw):
            return SimpleNamespace(returncode=0,stdout=b'true\n' if running else b'false\n',stderr=b'')
        return patch.object(guard,'run',side_effect=run),patch.object(guard.subprocess,'run',side_effect=sub)
    def test_sidecar_stopped_mid_run_is_skipped(self):
        r,s=self.fake(running=False)
        with r as run,s:self.g.docker_maintenance()
        self.assertTrue(any(c.args[0][1:3]==['exec','dind-dev-b'] for c in run.call_args_list))
        actions=[json.loads(l)['action'] for l in (self.g.state/'actions.jsonl').read_text().splitlines()]
        self.assertIn('session-stopped-during-maintenance',actions)
        self.assertIn('disposable-docker-maintenance',actions)
    def test_failure_in_a_running_sidecar_still_fails(self):
        r,s=self.fake(running=True)
        with r,s,self.assertRaises(RuntimeError):self.g.docker_maintenance()


class Inventory(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.root=Path(self.tmp.name).resolve()
        cfg=json.loads((HERE/'config.example.json').read_text())
        cfg.update(root=str(self.root),state_dir=str(self.root/'state'))
        self.g=guard.Guard(cfg)
        # Everything after the measurement talks to Docker or the sessions; not under test here.
        for name in ('install_client','collect_events','discover','publish'):setattr(self.g,name,Mock())
        self.g.disk=Mock(return_value={})
    def tearDown(self):self.tmp.cleanup()
    def container(self,name,id=None):
        ws=self.root/name;ws.mkdir(exist_ok=True)
        return {'Id':id or 'id-'+name,'Name':'/'+name,'State':{'Running':True},'SizeRw':5,
                'Mounts':[{'Source':str(ws),'Destination':'/workspace'}]}
    def run_inventory(self,method,names,size,ids={}):
        with patch.object(guard,'run',return_value=b''),patch.object(guard,'lost_registration',return_value=False), \
             patch.object(guard,'inspect_existing',return_value=[self.container(n,ids.get(n)) for n in names]), \
             patch.object(guard,'du',return_value=size) as du:
            rows={r['name']:r for r in getattr(self.g,method)()['sessions']}
        return rows,[Path(c.args[0]).name for c in du.call_args_list]

    def test_lifecycle_inventory_measures_only_sessions_it_has_no_size_for(self):
        # A container start used to re-measure every session: 21 du runs over ~5 GB checkouts,
        # 4.5-6 min of disk load right while the new session was being checked out (5 Dec 2026).
        first,_=self.run_inventory('inventory',['dev-old'],100)
        rows,measured=self.run_inventory('inventory_new',['dev-old','dev-new'],700)
        self.assertEqual(measured,['dev-new'])
        self.assertEqual(rows['dev-old']['bytes'],105)
        self.assertEqual(rows['dev-new']['bytes'],705)
        # The age of a reused size stays visible: clients refuse to trust one older than 3 h.
        self.assertEqual(rows['dev-old']['measured_at'],first['dev-old']['measured_at'])
        self.assertGreater(rows['dev-new']['measured_at'],first['dev-old']['measured_at'])

    def test_lifecycle_inventory_does_not_make_reused_sizes_look_fresh(self):
        # host-docker's gate and the sweep trust every size in the file by its `time`.
        self.run_inventory('inventory',['dev-old'],100)
        full=guard.read(self.g.state/'inventory.json')['time']
        self.run_inventory('inventory_new',['dev-old','dev-new'],700)
        self.assertEqual(guard.read(self.g.state/'inventory.json')['time'],full)

    def test_lifecycle_inventory_without_known_sizes_is_a_full_one(self):
        before=time.time()
        self.run_inventory('inventory_new',['dev-new'],700)
        self.assertGreaterEqual(guard.read(self.g.state/'inventory.json')['time'],before)

    def test_hourly_inventory_measures_every_session_again(self):
        first,_=self.run_inventory('inventory',['dev-old'],100)
        rows,measured=self.run_inventory('inventory',['dev-old'],300)
        self.assertEqual(measured,['dev-old'])
        self.assertEqual(rows['dev-old']['bytes'],305)
        self.assertEqual(rows['dev-old']['growth_since_last_bytes'],200)
        self.assertGreater(rows['dev-old']['measured_at'],first['dev-old']['measured_at'])

    def test_lifecycle_inventory_measures_a_container_created_again_under_the_name(self):
        # A deleted session's size must not become the size of a new one that reuses its name.
        self.run_inventory('inventory',['dev-old'],100)
        rows,measured=self.run_inventory('inventory_new',['dev-old'],700,ids={'dev-old':'another-container'})
        self.assertEqual(measured,['dev-old'])
        self.assertEqual(rows['dev-old']['bytes'],705)

    def test_lifecycle_inventory_measures_a_path_the_session_gained(self):
        first,_=self.run_inventory('inventory',['dev-old'],100)
        full=guard.read(self.g.state/'inventory.json')['time']
        dind=self.root/'dind';dind.mkdir()
        sidecar={'Id':'s','Name':'/dind-dev-old','State':{'Running':True},
                 'Mounts':[{'Source':str(dind),'Destination':'/var/lib/docker'}]}
        with patch.object(guard,'run',return_value=b''),patch.object(guard,'lost_registration',return_value=False), \
             patch.object(guard,'inspect_existing',return_value=[self.container('dev-old'),sidecar]), \
             patch.object(guard,'du',return_value=40) as du:
            row=self.g.inventory_new()['sessions'][0]
        self.assertEqual([c.args[0] for c in du.call_args_list],[str(dind)])
        self.assertEqual(row['bytes'],145)
        # One kept size is enough for the row and the file to stay as old as that size.
        self.assertEqual(row['measured_at'],first['dev-old']['measured_at'])
        self.assertEqual(guard.read(self.g.state/'inventory.json')['time'],full)

    def test_lifecycle_inventory_waits_for_a_running_inventory(self):
        # Both units write inventory.json. Failing on the lock instead would report an error on
        # every overlap of the hourly run with a container start.
        config=self.root/'config.json';config.write_text(json.dumps(self.g.c))
        done=threading.Event()
        def lifecycle():
            with patch.object(guard.sys,'argv',['devbox-storage','--config',str(config),'inventory-new']), \
                 patch.object(guard.Guard,'inventory_new',return_value=None):
                guard.main()
            done.set()
        with (self.g.state/'inventory.lock').open('w') as hourly:
            fcntl.flock(hourly,fcntl.LOCK_EX)
            t=threading.Thread(target=lifecycle);t.start()
            self.assertFalse(done.wait(0.3))
        t.join(5)
        self.assertTrue(done.is_set())

    def test_lifecycle_triggers_start_a_unit_the_installer_creates(self):
        tasks=re.search(r'^for task in (.+); do$',(HERE/'install.sh').read_text(),re.M).group(1).split()
        self.assertIn('inventory-new',tasks)
        started=re.findall(r"'systemctl','start','--no-block','([^']+)'",(HERE/'events.py').read_text())
        self.assertEqual(started,['devbox-storage-inventory-new.service'])


if __name__=='__main__':unittest.main()
