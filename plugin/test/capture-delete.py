"""Deletion regressions operate on disposable fixtures, never Owner captures."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('network_capture', Path(__file__).parent.parent/'server/network_capture.py')
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)

class DeleteTests(unittest.TestCase):
    vm = {'id': 'test-owned'}
    state = {'qemu': {'pid': 123, 'start': '456'}}
    cid = 'a'*32

    def fixture(self, root, status='completed', cid=None):
        cid = cid or self.cid
        folder = root/'captures'/cid; folder.mkdir(parents=True)
        owner = {'version': 1, 'vmId': self.vm['id'], 'captureId': cid, 'qemu': self.state['qemu']}
        manifest = {'captureId': cid, 'status': status, 'file': cid+'/capture.pcap', 'startedAt': c._now()}
        (folder/'owner.json').write_text(json.dumps(owner)); (folder/'manifest.json').write_text(json.dumps(manifest))
        (folder/'capture.pcap').write_bytes(b'legacy-capture')
        return folder

    def test_legacy_final_record_removed_while_neighbor_export_and_vm_files_survive(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = self.fixture(root); other = self.fixture(root, cid='b'*32)
            exported = root/'exported.pcap'; exported.write_bytes(b'export-copy')
            disk = root/'system.qcow2'; disk.write_bytes(b'preserve-vm')
            result = c.delete_capture(self.vm, root, self.state, self.cid, True)
            self.assertEqual(result, {'id': self.vm['id'], 'captureId': self.cid, 'deleted': True, 'bytesDeleted': 14})
            self.assertFalse(folder.exists()); self.assertTrue(other.exists())
            self.assertEqual(exported.read_bytes(), b'export-copy'); self.assertEqual(disk.read_bytes(), b'preserve-vm')
            self.assertEqual(len(c.list_captures(self.vm, root, self.state)), 1)

    def test_batch_deletes_final_records_and_leaves_every_active_file_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); ids = [format(i, '032x') for i in range(1, 7)]
            folders = [self.fixture(root, status, cid) for cid, status in zip(ids, ['completed','running','error','starting','interrupted','stopping'])]
            before = {str(p): p.read_bytes() for folder in folders[1::2] for p in folder.iterdir()}
            with patch.object(c, 'stop', side_effect=AssertionError('must not stop capture')):
                result = c.delete_many(self.vm, root, self.state, ids, True)
            self.assertEqual({k: result[k] for k in ['id','requested','deleted','skipped','failed','bytesDeleted']},
                             {'id':self.vm['id'],'requested':6,'deleted':3,'skipped':3,'failed':0,'bytesDeleted':42})
            self.assertEqual([v['status'] for v in result['results']], ['deleted','skipped']*3)
            self.assertTrue(all(v['code']=='CAPTURE_ACTIVE' for v in result['results'][1::2]))
            self.assertEqual(before, {str(p): p.read_bytes() for folder in folders[1::2] for p in folder.iterdir()})
            self.assertFalse(any(p.name.startswith('.delete-') for p in (root/'captures').iterdir()))

    def test_batch_validates_entire_request_before_any_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = self.fixture(root)
            for ids in [None, self.cid, [], [self.cid, '../outside'], [self.cid, self.cid], [1], [format(i, '032x') for i in range(101)]]:
                with self.subTest(ids=ids), self.assertRaises(ValueError): c.delete_many(self.vm, root, self.state, ids, True)
            for confirm in [None, False, 1, 'true']:
                with self.assertRaises(ValueError): c.delete_many(self.vm, root, self.state, [self.cid], confirm)
            self.assertEqual((folder/'capture.pcap').read_bytes(), b'legacy-capture')
            self.assertFalse((folder/'worker.lock').exists())

    def test_batch_continues_after_missing_unknown_wrong_owner_and_unsafe_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); ids = [format(i, '032x') for i in range(1, 6)]
            unknown = self.fixture(root, 'unknown', ids[1]); wrong = self.fixture(root, cid=ids[2]); unsafe = self.fixture(root, cid=ids[3]); good = self.fixture(root, cid=ids[4])
            owner = json.loads((wrong/'owner.json').read_text()); owner['vmId']='other'; (wrong/'owner.json').write_text(json.dumps(owner))
            (unsafe/'unexpected').write_text('preserve')
            result = c.delete_many(self.vm, root, self.state, ids, True)
            self.assertEqual([v['status'] for v in result['results']], ['failed']*4+['deleted'])
            self.assertEqual(result['results'][0]['code'], 'CAPTURE_NOT_FOUND')
            self.assertEqual(result['failed'], 4); self.assertFalse(good.exists())
            for folder in [unknown,wrong,unsafe]: self.assertEqual((folder/'capture.pcap').read_bytes(), b'legacy-capture')

    def test_batch_skips_live_worker_even_when_manifest_is_final(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = self.fixture(root)
            with (folder/'worker.lock').open('wb') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = c.delete_many(self.vm, root, self.state, [self.cid], True)
            self.assertEqual(result['results'][0]['code'], 'CAPTURE_ACTIVE'); self.assertEqual(result['skipped'], 1)
            self.assertFalse((folder/'stop').exists()); self.assertEqual((folder/'capture.pcap').read_bytes(), b'legacy-capture')

    def test_batch_continues_after_io_failure_and_preserves_retryable_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); first = self.fixture(root); second = self.fixture(root, cid='b'*32)
            real_unlink = os.unlink; failed = False
            def fail_once(name, *args, **kwargs):
                nonlocal failed
                if name=='capture.pcap' and not failed:
                    failed=True; raise OSError('injected IO failure')
                return real_unlink(name, *args, **kwargs)
            with patch.object(c.os, 'unlink', side_effect=fail_once):
                result = c.delete_many(self.vm, root, self.state, [self.cid,'b'*32], True)
            self.assertEqual([v['status'] for v in result['results']], ['failed','deleted'])
            self.assertTrue(first.exists()); self.assertFalse(second.exists())
            self.assertEqual(c.delete_many(self.vm, root, self.state, [self.cid], True)['deleted'], 1)

    def test_failed_or_interrupted_capture_without_pcap_or_hash_can_be_deleted(self):
        for status in ['error', 'interrupted']:
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); folder = self.fixture(root, status); (folder/'capture.pcap').unlink()
                self.assertEqual(c.delete_capture(self.vm, root, self.state, self.cid, True)['bytesDeleted'], 0)
                self.assertFalse(folder.exists())

    def test_confirmation_scope_and_capture_id_are_checked_before_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = self.fixture(root)
            for confirm in [None, False, 1, 'true']:
                with self.assertRaises(ValueError): c.delete_capture(self.vm, root, self.state, self.cid, confirm)
            for cid in ['../outside', '', 'A'*32]:
                with self.assertRaises(ValueError): c.delete_capture(self.vm, root, self.state, cid, True)
            with self.assertRaises(ValueError): c.delete_capture({'id':'other-vm'}, root, self.state, self.cid, True)
            self.assertEqual((folder/'capture.pcap').read_bytes(), b'legacy-capture')

    def test_active_unknown_live_worker_and_worker_lock_are_never_deleted(self):
        for status in ['starting', 'running', 'stopping', 'unknown']:
            with self.subTest(status=status), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); folder = self.fixture(root, status)
                with self.assertRaises(ValueError): c.delete_capture(self.vm, root, self.state, self.cid, True)
                self.assertTrue((folder/'owner.json').exists())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); folder = self.fixture(root)
            with patch.object(c, '_worker_alive', return_value=True):
                with self.assertRaises(ValueError): c.delete_capture(self.vm, root, self.state, self.cid, True)
            with (folder/'worker.lock').open('wb') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaises(ValueError): c.delete_capture(self.vm, root, self.state, self.cid, True)
            self.assertTrue((folder/'capture.pcap').exists())

    def test_unsafe_or_unknown_entries_are_rejected_without_partial_deletion(self):
        for kind in ['symlink','hardlink','subdirectory','unknown-file']:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp); folder=self.fixture(root); outside=root/'outside'; outside.write_text('preserve')
                if kind in ['symlink','hardlink']:
                    (folder/'capture.pcap').unlink()
                    if kind=='symlink': (folder/'capture.pcap').symlink_to(outside)
                    else: os.link(outside,folder/'capture.pcap')
                elif kind=='subdirectory': (folder/'unexpected').mkdir()
                else: (folder/'unexpected.txt').write_text('preserve')
                with self.assertRaises(ValueError): c.delete_capture(self.vm,root,self.state,self.cid,True)
                self.assertEqual(outside.read_text(),'preserve'); self.assertTrue((folder/'owner.json').exists())

    def test_symlink_capture_directory_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); folder=self.fixture(root); other=root/'elsewhere'; folder.rename(other); folder.symlink_to(other,target_is_directory=True)
            with self.assertRaises(ValueError): c.delete_capture(self.vm,root,self.state,self.cid,True)
            self.assertTrue((other/'capture.pcap').exists())

    def test_leftover_qmp_objects_require_journal_and_cleanup_success(self):
        for mode in ['owned','unowned','failure']:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp); folder=self.fixture(root,'error'); calls=[]
                if mode!='unowned': (folder/'objects.json').write_text(json.dumps({'filter':True,'char':True}))
                def qmp(vm,record,command,args=None):
                    calls.append((command,args))
                    if command=='qom-list':return [{'name':'agentos-cap-'+self.cid},{'name':'unrelated'}]
                    if command=='query-chardev':return [{'label':'agentos-char-'+self.cid},{'label':'unrelated'}]
                    if mode=='failure':raise ValueError('cleanup failed')
                    return {}
                with patch.object(c,'owned_qemu',return_value=True),patch.object(c,'qmp',side_effect=qmp):
                    if mode=='owned':self.assertTrue(c.delete_capture(self.vm,root,self.state,self.cid,True)['deleted'])
                    else:
                        with self.assertRaises(ValueError):c.delete_capture(self.vm,root,self.state,self.cid,True)
                        self.assertTrue((folder/'owner.json').exists());self.assertTrue((folder/'capture.pcap').exists())
                mutations=[(cmd,args) for cmd,args in calls if cmd in ['object-del','chardev-remove']]
                if mode=='unowned':self.assertEqual(mutations,[])
                else:self.assertEqual(mutations,[('object-del',{'id':'agentos-cap-'+self.cid}),('chardev-remove',{'id':'agentos-char-'+self.cid})])

    def test_pcap_unlink_failure_keeps_owner_and_manifest_for_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);folder=self.fixture(root);unlink=os.unlink
            def denied(name,*args,**kwargs):
                if Path(name).name=='capture.pcap':raise PermissionError('file busy')
                return unlink(name,*args,**kwargs)
            with patch.object(c.os,'unlink',side_effect=denied):
                with self.assertRaises(PermissionError):c.delete_capture(self.vm,root,self.state,self.cid,True)
            self.assertTrue((folder/'owner.json').exists());self.assertTrue((folder/'manifest.json').exists())

    def test_late_unlink_failure_restores_missing_metadata_and_allows_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);folder=self.fixture(root);unlink=os.unlink
            def denied(name,*args,**kwargs):
                if Path(name).name=='owner.json':raise PermissionError('metadata busy')
                return unlink(name,*args,**kwargs)
            with patch.object(c.os,'unlink',side_effect=denied):
                with self.assertRaises(PermissionError):c.delete_capture(self.vm,root,self.state,self.cid,True)
            self.assertEqual(len(c.list_captures(self.vm,root,self.state)),1)
            self.assertTrue(c.delete_capture(self.vm,root,self.state,self.cid,True)['deleted'])

    def test_replacement_runtime_directory_cannot_be_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);folder=self.fixture(root,'interrupted')
            with patch.object(c,'RUNTIME_ROOT',root/'runtime'):
                runtime=c._runtime(self.vm,root,self.cid);runtime.mkdir(parents=True)
                (runtime/'preserve.txt').write_text('other')
                (folder/'runtime.json').write_text(json.dumps({'device':-1,'inode':-1}))
                with self.assertRaises(ValueError):c.delete_capture(self.vm,root,self.state,self.cid,True)
                self.assertEqual((runtime/'preserve.txt').read_text(),'other')
            self.assertTrue((folder/'capture.pcap').exists())

    def test_hard_exit_during_deletion_keeps_list_and_confirmed_retry_working(self):
        for stage in ['manifest.json','owner.json','directory']:
            with self.subTest(stage=stage),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);folder=self.fixture(root);other=self.fixture(root,cid='b'*32)
                pid=os.fork()
                if pid==0:
                    unlink,rmdir=os.unlink,os.rmdir
                    def crash_unlink(name,*args,**kwargs):
                        result=unlink(name,*args,**kwargs)
                        if name==stage:os._exit(91)
                        return result
                    def crash_rmdir(name,*args,**kwargs):
                        result=rmdir(name,*args,**kwargs)
                        if stage=='directory':os._exit(91)
                        return result
                    with patch.object(c.os,'unlink',side_effect=crash_unlink),patch.object(c.os,'rmdir',side_effect=crash_rmdir):
                        c.delete_capture(self.vm,root,self.state,self.cid,True)
                    os._exit(92)
                self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]),91)
                rows=c.list_captures(self.vm,root,self.state)
                self.assertEqual({row['captureId'] for row in rows},{self.cid,'b'*32})
                self.assertEqual(next(row for row in rows if row['captureId']==self.cid)['status'],'interrupted')
                with self.assertRaises(ValueError):c.delete_capture(self.vm,root,self.state,self.cid,False)
                self.assertTrue(c.delete_capture(self.vm,root,self.state,self.cid,True)['deleted'])
                self.assertFalse(folder.exists());self.assertTrue((other/'capture.pcap').exists())
                self.assertEqual([row['captureId'] for row in c.list_captures(self.vm,root,self.state)],['b'*32])

    def test_missing_metadata_without_a_valid_delete_journal_is_not_authorized(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);folder=self.fixture(root);(folder/'manifest.json').unlink()
            with self.assertRaises(FileNotFoundError):c.delete_capture(self.vm,root,self.state,self.cid,True)
            self.assertTrue((folder/'capture.pcap').exists())
            (root/'captures'/('.delete-'+self.cid+'.json')).write_text(json.dumps({'version':1,'vmId':'other-vm','captureId':self.cid,'confirmed':True}))
            with self.assertRaises(ValueError):c.delete_capture(self.vm,root,self.state,self.cid,True)
            self.assertTrue((folder/'capture.pcap').exists())

    def test_delete_journal_does_not_authorize_replaced_owner_or_active_manifest(self):
        for damage in ['owner','status']:
            with self.subTest(damage=damage),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);folder=self.fixture(root)
                owner=json.loads((folder/'owner.json').read_text());manifest=c._manifest(folder,owner)
                c._commit_delete_journal(folder,self.vm,owner,manifest)
                if damage=='owner':owner['vmId']='other-vm';(folder/'owner.json').write_text(json.dumps(owner))
                else:manifest['status']='running';(folder/'manifest.json').write_text(json.dumps(manifest))
                with self.assertRaises(ValueError):c.delete_capture(self.vm,root,self.state,self.cid,True)
                self.assertTrue((folder/'capture.pcap').exists())

if __name__=='__main__':unittest.main()
