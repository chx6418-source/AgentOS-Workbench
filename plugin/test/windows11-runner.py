import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
import time
import zlib
import struct
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('runner', Path(__file__).parent.parent / 'server' / 'windows11-runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

class VmLockContentionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.enterContext(patch.object(runner, 'RUNTIME_ROOT', self.root / 'runtime'))
        self.enterContext(patch.object(runner, 'HOST_ROOT', self.root / 'host'))
        runner.HOST_ROOT.mkdir()
        self.token = 'a' * 64
        (runner.HOST_ROOT / 'owner.json').write_text(json.dumps({'token': self.token}))
        disk = self.root / 'disk.qcow2'
        disk.write_bytes(b'test disk')
        self.vm = {'id': 'test-contention', 'diskFile': str(disk),
                   'metaDir': str(self.root / 'metadata'), 'memMb': 6144}
        locks = runner.RUNTIME_ROOT / 'locks'
        locks.mkdir(parents=True)
        self.lock_file = locks / 'test-contention.lock'

    def test_network_and_capture_dispatch_wait_for_transient_real_lock_without_repeating_operation(self):
        for action in ['network-status', 'capture-list', 'capture-start', 'capture-stop']:
            with self.subTest(action=action), self.lock_file.open('a') as holder:
                runner.fcntl.flock(holder, runner.fcntl.LOCK_EX | runner.fcntl.LOCK_NB)
                release = threading.Timer(.12, runner.fcntl.flock, args=(holder, runner.fcntl.LOCK_UN))
                release.start()
                calls = []
                def operation(*args):
                    calls.append(args)
                    with self.lock_file.open('a') as competing:
                        with self.assertRaises(BlockingIOError):
                            runner.fcntl.flock(competing, runner.fcntl.LOCK_EX | runner.fcntl.LOCK_NB)
                    return {'completed': action}
                try:
                    with patch.object(runner, 'dispatch_vm', side_effect=operation):
                        try:
                            result = runner.dispatch(action, {'ownerToken': self.token, 'vm': self.vm})
                        except ValueError as error:
                            self.fail(f'{action} rejected a transient lock: {error}')
                    self.assertEqual(result, {'completed': action})
                    self.assertEqual(len(calls), 1)
                finally:
                    release.join()

    def test_wait_timeout_is_bounded_and_never_enters_locked_operation(self):
        with self.lock_file.open('a') as holder:
            runner.fcntl.flock(holder, runner.fcntl.LOCK_EX | runner.fcntl.LOCK_NB)
            started = time.monotonic()
            try:
                with self.assertRaisesRegex(ValueError, '此虚拟机正在执行其它操作'):
                    with runner.vm_lock(self.vm, wait_seconds=.12):
                        self.fail('entered an operation while another holder owned the lock')
            except TypeError as error:
                self.fail(f'bounded contention wait is unavailable: {error}')
            elapsed = time.monotonic() - started
            self.assertGreaterEqual(elapsed, .1)
            self.assertLess(elapsed, .6)
        with runner.vm_lock(self.vm):
            pass

    def test_default_lock_and_existing_dispatch_actions_still_fail_immediately(self):
        with self.lock_file.open('a') as holder:
            runner.fcntl.flock(holder, runner.fcntl.LOCK_EX | runner.fcntl.LOCK_NB)
            started = time.monotonic()
            with self.assertRaisesRegex(ValueError, '此虚拟机正在执行其它操作'):
                with runner.vm_lock(self.vm):
                    self.fail('default lock entered a contended operation')
            for action in ['prepare', 'start', 'stop', 'cleanup', 'status', 'console',
                           'eject-installation-media', 'desktop-input']:
                with self.subTest(action=action), patch.object(runner, 'dispatch_vm') as operation:
                    with self.assertRaisesRegex(ValueError, '此虚拟机正在执行其它操作'):
                        runner.dispatch(action, {'ownerToken': self.token, 'vm': self.vm})
                    operation.assert_not_called()
            self.assertLess(time.monotonic() - started, .3)

    def test_capture_mutation_failure_is_not_retried_after_lock_acquisition(self):
        calls = []
        def operation(*args):
            calls.append(args)
            raise ValueError('mutation failed')
        with patch.object(runner, 'dispatch_vm', side_effect=operation):
            with self.assertRaisesRegex(ValueError, 'mutation failed'):
                runner.dispatch('capture-start', {'ownerToken': self.token, 'vm': self.vm})
        self.assertEqual(len(calls), 1)
        with runner.vm_lock(self.vm):
            pass

class OwnershipTests(unittest.TestCase):
    def test_ppm_conversion_returns_lossless_png_and_rejects_truncated_or_oversized_images(self):
        pixels=bytes([255,0,0,0,128,255])
        png,width,height=runner.ppm_to_png(b'P6\n2 1\n255\n'+pixels)
        self.assertEqual((width,height),(2,1));self.assertTrue(png.startswith(b'\x89PNG\r\n\x1a\n'))
        cursor=8;data=b''
        while cursor<len(png):
            size=struct.unpack('>I',png[cursor:cursor+4])[0];kind=png[cursor+4:cursor+8]
            if kind==b'IDAT':data+=png[cursor+8:cursor+8+size]
            cursor+=size+12
        self.assertEqual(zlib.decompress(data),b'\0'+pixels)
        for bad in [b'P6\n2 1\n255\n'+pixels[:-1],b'P6\n999999 1\n255\n']:
            with self.assertRaises(ValueError):runner.ppm_to_png(bad)

    def test_desktop_input_validates_pixels_and_fixed_keycodes_before_monitor_mutations(self):
        calls=[]
        def monitor(vm,cmd,args=None):calls.append((cmd,args));return {}
        with patch.object(runner,'capture_desktop',return_value={'width':1920,'height':1080}),patch.object(runner,'qmp',side_effect=monitor):
            runner.desktop_input({}, {'action':'click','x':1919,'y':1079,'button':'left'})
            self.assertEqual(calls[0][1]['events'][0]['data']['value'],32767)
            self.assertEqual(calls[-1][1]['events'][0]['data']['down'],False)
            calls.clear()
            for bad in [{'action':'click','x':1920,'y':0},{'action':'key','key':'qmp-reset'},{'action':'text','text':'not-qmp-text'}]:
                with self.assertRaises(ValueError):runner.desktop_input({},bad)
            self.assertEqual(calls,[])

    def test_console_wakes_only_confirmed_acpi_suspension(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);(root/'console.secret').write_text('abcdEF12');calls=[]
            for initial in ['suspended','paused','running']:
                current=[initial];calls.clear()
                def monitor(vm,cmd,args=None):
                    calls.append(cmd)
                    if cmd=='query-vnc':return {'enabled':True,'host':'127.0.0.1','service':'5999','auth':'vnc'}
                    if cmd=='query-status':return {'status':current[0]}
                    if cmd=='query-current-machine':return {'wakeup-suspend-support':True}
                    if cmd=='system_wakeup':current[0]='running';return {}
                with patch.object(runner,'owned_running',return_value=True),patch.object(runner,'qmp',side_effect=monitor):
                    runner.console_connection({'id':'test-owned'},root,{'console':{'port':5999}})
                self.assertEqual('system_wakeup' in calls,initial=='suspended')
                self.assertNotIn('cont',calls)

    def test_automatic_dvd_activation_stops_permanently_after_disk_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);disk=root/'disk';disk.write_bytes(b'blank');calls=[]
            vm={'id':'test-owned','automaticInstall':True,'diskFile':str(disk),'blankDiskSha256':runner.hashlib.sha256(b'blank').hexdigest()}
            def monitor(*args):
                calls.append(args)
                if len(calls)==8: disk.write_bytes(b'Windows wrote partition data')
            with patch.object(runner,'qmp',side_effect=monitor),patch.object(runner.time,'sleep'):
                runner.activate_installation_boot(vm,root)
                first=len(calls);self.assertEqual(first,8)
                disk.write_bytes(b'blank')
                runner.activate_installation_boot(vm,root);self.assertEqual(len(calls),first)
                runner.activate_installation_boot({'id':'manual'},root);self.assertEqual(len(calls),first)

    def test_failed_dvd_key_or_expired_window_remains_recoverable_only_while_disk_is_blank(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);disk=root/'disk';disk.write_bytes(b'blank');calls=[]
            vm={'id':'test-owned','automaticInstall':True,'diskFile':str(disk),'blankDiskSha256':runner.hashlib.sha256(b'blank').hexdigest()}
            with patch.object(runner,'qmp',side_effect=OSError('not ready')),patch.object(runner.time,'sleep'):
                result=runner.activate_installation_boot(vm,root);self.assertEqual(result['state'],'pending')
            with patch.object(runner,'qmp',side_effect=lambda *args:calls.append(args)),patch.object(runner.time,'sleep'):
                runner.activate_installation_boot(vm,root);self.assertEqual(len(calls),20)
                disk.unlink();runner.activate_installation_boot(vm,root);self.assertEqual(len(calls),20)

    def test_eject_installation_ejects_both_readonly_cds_before_persisting_detached_state(self):
        with tempfile.TemporaryDirectory() as folder:
            inserted={'installiso':True,'displaydrivers':True};calls=[]
            def monitor(vm,execute,args=None):
                calls.append((execute,args))
                if execute=='query-block':return [{'device':name,**({'inserted':{'ro':True}} if present else {})} for name,present in inserted.items()]
                if execute=='eject':
                    self.assertFalse(args['force']);inserted[args['device']]=False
            with patch.object(runner,'ensure_metadata',return_value=Path(folder)),patch.object(runner,'read_state',return_value={}),patch.object(runner,'owned_running',return_value=True),patch.object(runner,'qmp',side_effect=monitor):
                result=runner.dispatch_vm('eject-installation-media',{'id':'test-owned'},'a'*64)
            self.assertFalse(result['installationMediaAttached']);self.assertFalse(any(inserted.values()))

    def test_qxl_missing_module_fails_before_creating_firmware_or_tpm_state(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);disk=root/'system.qcow2';disk.write_bytes(b'owned disk')
            vm={'id':'test-owned','diskFile':str(disk),'metaDir':str(root/'metadata'),'memMb':4096,'graphics':'qxl'}
            with patch.object(runner,'probe',return_value={'available':True,'qxl':False}):
                with self.assertRaisesRegex(ValueError,'QXL'):runner.prepare(vm,'a'*64)
            self.assertFalse((root/'metadata').exists())

    def test_console_secret_is_private_and_fresh_and_only_loopback_is_exposed(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            self.assertTrue(callable(getattr(runner,'configure_console',None)))
            args, record=runner.configure_console({'consolePort':5999},root)
            self.assertIn('127.0.0.1:99,password-secret=agentos-vnc-password',args)
            secret=(root/'console.secret').read_text()
            self.assertEqual(len(secret),8)
            self.assertEqual((root/'console.secret').stat().st_mode & 0o777,0o600)
            self.assertNotIn(secret,json.dumps(record))
            runner.configure_console({'consolePort':5999},root)
            self.assertNotEqual(secret,(root/'console.secret').read_text())
            for port in [0,5900,65536,'5999',True]:
                with self.assertRaises(ValueError):runner.configure_console({'consolePort':port},root)

    def test_console_reconnect_refuses_foreign_or_mismatched_endpoint(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);(root/'console.secret').write_text('abcdEF12')
            state={'console':{'port':5999}}
            vm={'id':'test-owned'}
            self.assertTrue(callable(getattr(runner,'console_connection',None)))
            with patch.object(runner,'owned_running',return_value=False):
                with self.assertRaises(ValueError):runner.console_connection(vm,root,state)
            with patch.object(runner,'owned_running',return_value=True),patch.object(runner,'qmp',return_value={'enabled':True,'host':'0.0.0.0','service':'5999','auth':'vnc'}):
                with self.assertRaises(ValueError):runner.console_connection(vm,root,state)
            with patch.object(runner,'owned_running',return_value=True),patch.object(runner,'qmp',return_value={'enabled':True,'host':'127.0.0.1','service':'5999','auth':'vnc'}):
                self.assertEqual(runner.console_connection(vm,root,state),{'port':5999,'password':'abcdEF12'})

    def test_lifecycle_lock_blocks_a_second_process_before_state_or_tpm_changes(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(runner, 'RUNTIME_ROOT', Path(folder)):
            with runner.vm_lock({'id':'test-owned'}):
                pid=os.fork()
                if pid==0:
                    try:
                        with runner.vm_lock({'id':'test-owned'}):
                            os._exit(1)
                    except ValueError:
                        os._exit(0)
                self.assertEqual(os.waitpid(pid,0)[1],0)
            with runner.vm_lock({'id':'test-owned'}):
                pass

    def test_missing_installation_media_does_not_block_status_stop_or_eject(self):
        vm={'id':'test-owned','diskFile':'/missing-disk.qcow2','isoFile':'/missing.iso','metaDir':'/owned/metadata','memMb':6144}
        runner.validate_vm(vm,require_images=False)
        with self.assertRaises(ValueError):
            runner.validate_vm(vm)
    def test_invalid_id_is_rejected_before_any_directory_creation(self):
        with self.assertRaises(ValueError):
            runner.validate_vm({'id': '../escape'})

    def test_existing_metadata_cannot_be_adopted_without_matching_token(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / '.agentos-standard.json').write_text(json.dumps({'id': 'test-owned', 'owner': 'another'}))
            with self.assertRaises(ValueError):
                runner.ensure_metadata({'id': 'test-owned', 'metaDir': folder}, 'owner-token')

    def test_an_unrelated_live_process_is_never_treated_as_the_vm(self):
        self.assertFalse(runner.process_matches({'pid': os.getpid(), 'start': runner.process_start(os.getpid())}, 'AgentOS-Windows11-test-owned'))

    def test_exiting_process_with_empty_command_is_not_a_foreign_live_vm(self):
        with patch.object(runner, 'process_start', return_value='same-start'), patch.object(runner, 'process_matches', return_value=False), patch.object(Path, 'read_bytes', return_value=b''):
            self.assertFalse(runner.owned_running({'id':'test-owned'}, {'qemu':{'pid':12345,'start':'same-start'}}))
        with patch.object(runner, 'process_start', return_value='same-start'), patch.object(runner, 'process_matches', return_value=False), patch.object(Path, 'read_bytes', return_value=b'unrelated-user-process\0'):
            with self.assertRaises(ValueError):
                runner.owned_running({'id':'test-owned'}, {'qemu':{'pid':12345,'start':'same-start'}})

    def test_exited_zombie_is_stopped_instead_of_an_unrelated_live_process(self):
        pid = os.fork()
        if pid == 0:
            os._exit(0)
        try:
            for attempt in range(100):
                fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
                if fields[0] == 'Z':
                    break
                time.sleep(.01)
            self.assertIsNone(runner.process_start(pid))
            self.assertFalse(runner.owned_running({'id':'test-owned'}, {'qemu':{'pid':pid,'start':fields[19]}}))
        finally:
            os.waitpid(pid,0)

if __name__ == '__main__':
    unittest.main()
