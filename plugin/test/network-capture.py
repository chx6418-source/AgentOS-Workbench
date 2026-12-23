"""Isolated stdlib tests: never contact the running Owner VM."""
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location('network_capture', Path(__file__).parent.parent / 'server' / 'network_capture.py')
capture = importlib.util.module_from_spec(spec)
if spec.origin and Path(spec.origin).exists():
    spec.loader.exec_module(capture)


class WriterTests(unittest.TestCase):
    def test_pcap_header_and_complete_record_obey_total_file_limit(self):
        stream = io.BytesIO()
        writer = capture.PcapWriter(stream, 54)
        self.assertTrue(writer.packet(b'abcdefghijklmn', 123.25))
        self.assertFalse(writer.packet(b'abcdefghijklmn', 124))
        self.assertEqual(len(stream.getvalue()), 54)
        self.assertEqual(writer.packets, 1)
        self.assertEqual(struct.unpack('<IHHIIII', stream.getvalue()[:24]),
                         (0xa1b2c3d4, 2, 4, 0, 0, 65535, 1))
        self.assertEqual(struct.unpack('<IIII', stream.getvalue()[24:40]), (123, 250000, 14, 14))

    def test_invalid_ethernet_and_oversize_frames_never_write_partial_records(self):
        stream = io.BytesIO(); writer = capture.PcapWriter(stream, 200000)
        for data in [b'', b'x' * 13, b'x' * 65536]:
            with self.assertRaises(ValueError): writer.packet(data)
        self.assertEqual(len(stream.getvalue()), 24)

    def test_framing_rejects_zero_huge_or_truncated_packets(self):
        for data in [struct.pack('>I', 0), struct.pack('>I', 65536), struct.pack('>I', 14) + b'x']:
            left, right = socket.socketpair()
            try:
                right.sendall(data); right.shutdown(socket.SHUT_WR)
                with self.assertRaises((ValueError, EOFError)):
                    capture.read_frame(left, time.monotonic() + .5)
            finally: left.close(); right.close()

    def test_idle_and_partial_frame_respect_deadline(self):
        left, right = socket.socketpair()
        try:
            right.sendall(b'\x00')
            before = time.monotonic()
            with self.assertRaises(TimeoutError): capture.read_frame(left, before + .08)
            self.assertLess(time.monotonic() - before, .5)
        finally: left.close(); right.close()

    def test_partial_disk_write_rolls_back_the_incomplete_record(self):
        class ShortWrite(io.BytesIO):
            short = False
            def write(self, data):
                if self.short:
                    super().write(data[:5]); return 5
                return super().write(data)
        stream = ShortWrite(); writer = capture.PcapWriter(stream, 1000); stream.short = True
        with self.assertRaises(OSError): writer.packet(b'x'*14)
        self.assertEqual(len(stream.getvalue()), 24)
        self.assertEqual(writer.packets, 0)


class OwnershipTests(unittest.TestCase):
    vm = {'id': 'test-owned'}
    state = {'qemu': {'pid': 123, 'start': '456'}}

    def test_invalid_options_or_unverified_network_never_spawn(self):
        network = {'verified': True, 'mode': 'isolated', 'netdevId': 'n0'}
        with tempfile.TemporaryDirectory() as folder, patch.object(capture.subprocess, 'Popen') as spawn:
            for options in [{'maxBytes': 65535}, {'durationSeconds': 4}, {'durationSeconds': True},
                            {'maxBytes': 134217729}, {'interface': 'eth0'}, {'netdevId': 'other'}, {'path': '/tmp/out'}]:
                with self.assertRaises(ValueError): capture.start(self.vm, folder, self.state, network, options)
            with self.assertRaises(ValueError): capture.start(self.vm, folder, self.state, {'verified': False}, {})
            spawn.assert_not_called()

    def test_target_identity_mismatch_prevents_qmp_mutation(self):
        with patch.object(capture, 'process_start', return_value='999'), patch.object(capture.socket, 'socket') as connect:
            with self.assertRaises(ValueError): capture.qmp(self.vm, self.state['qemu'], 'object-del', {'id': 'x'})
            connect.assert_not_called()

    def test_same_pid_start_but_other_qemu_name_is_rejected(self):
        with patch.object(capture, 'process_start', return_value='456'), patch.object(capture, 'process_command', return_value=[b'qemu-system-x86_64', b'-name', b'AgentOS-Windows11-other']):
            self.assertFalse(capture.owned_qemu(self.vm, self.state['qemu']))

    def test_symlink_ancestor_and_capture_directory_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); (root/'real').mkdir()
            try: (root/'link').symlink_to(root/'real', target_is_directory=True)
            except OSError: self.skipTest('symlink privilege absent')
            with self.assertRaises(ValueError): capture.safe_path(root/'link'/'child')

    def test_cross_vm_or_unsafe_capture_id_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('a'*32); directory.mkdir(parents=True)
            (directory/'owner.json').write_text(json.dumps({'captureId': 'a'*32, 'vmId': 'other'}))
            with self.assertRaises(ValueError): capture.stop(self.vm, root, self.state, 'a'*32)
            for bad in ['../escape', 'A'*32, 'a'*31, '']:
                with self.assertRaises(ValueError): capture.stop(self.vm, root, self.state, bad)

    def test_cleanup_only_removes_its_own_identifiers(self):
        calls = []
        with patch.object(capture, 'qmp', side_effect=lambda vm, record, command, args=None: calls.append((command, args))):
            errors = capture.cleanup(self.vm, self.state['qemu'], 'a'*32, True, True)
        self.assertEqual(errors, [])
        self.assertEqual(calls, [('object-del', {'id': 'agentos-cap-'+'a'*32}), ('chardev-remove', {'id': 'agentos-char-'+'a'*32})])

    def test_cleanup_failure_reports_safe_reason_without_qmp_payload(self):
        with patch.object(capture, 'qmp', side_effect=ValueError('secret packet data')), patch.object(capture, 'owned_qemu', return_value=True):
            errors = capture.cleanup(self.vm, self.state['qemu'], 'a'*32, True, True)
        self.assertEqual(errors, ['filter-cleanup-failed', 'chardev-cleanup-failed'])

    def test_worker_writes_hash_and_cleans_up_after_size_bound(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('b'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'b'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu'],
                     'network': {'mode': 'isolated', 'netdevId': 'n0'}, 'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'b'*32, 'status': 'starting', 'file': 'b'*32+'/capture.pcap'}))
            calls = []; sender = []; threads = []
            def monitor(vm, record, command, args=None):
                calls.append((command, args))
                if command == 'query-chardev': return []
                if command == 'qom-list': return []
                if command == 'chardev-add':
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    peer.connect(args['backend']['data']['addr']['data']['path']); sender.append(peer)
                if command == 'object-add':
                    def send():
                        with sender[0]:
                            try:
                                for _ in range(100): sender[0].sendall(struct.pack('>I', 1400)+b'x'*1400)
                            except (OSError, BrokenPipeError): pass
                    thread = threading.Thread(target=send); thread.start(); threads.append(thread)
                return {}
            with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'owned_qemu', return_value=True), patch.object(capture, '_peer'), patch.object(capture, 'qmp', side_effect=monitor):
                capture._worker(root, 'b'*32)
            for thread in threads: thread.join(2)
            manifest = json.loads((directory/'manifest.json').read_text())
            data = (directory/'capture.pcap').read_bytes()
            self.assertEqual(manifest['status'], 'completed')
            self.assertEqual(manifest['reason'], 'size-limit')
            self.assertEqual(manifest['packets'], 46)
            self.assertEqual(manifest['bytes'], 65160)
            self.assertEqual(len(data), 65160)
            self.assertEqual(manifest['sha256'], capture.hashlib.sha256(data).hexdigest())
            self.assertFalse(list((root/'run'/'captures').glob('*/mirror.sock')))
            self.assertEqual([entry[0] for entry in calls][-2:], ['object-del', 'chardev-remove'])
            mirror = next(args for command, args in calls if command == 'object-add')
            self.assertEqual(mirror['netdev'], 'n0'); self.assertFalse(mirror['vnet_hdr_support'])
            socket_backend = next(args['backend']['data'] for command, args in calls if command == 'chardev-add')
            self.assertFalse(socket_backend['server'])
            self.assertNotIn('wait', socket_backend)

    def test_journalled_qmp_timeout_is_cleaned_even_if_reply_was_lost(self):
        # A lost command reply can still mean QEMU created the resource.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('c'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'c'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu'],
                     'network': {'mode': 'isolated', 'netdevId': 'n0'}, 'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'c'*32, 'status': 'starting', 'file': 'c'*32+'/capture.pcap'}))
            calls = []
            def monitor(vm, record, command, args=None):
                calls.append(command)
                if command == 'query-chardev' or command == 'qom-list': return []
                if command == 'chardev-add': raise TimeoutError()
                return {}
            with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'owned_qemu', return_value=True), patch.object(capture, 'qmp', side_effect=monitor):
                capture._worker(root, 'c'*32)
            self.assertIn('chardev-remove', calls)

    def test_object_setup_timeout_is_error_not_completed_capture(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('c'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'c'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu'],
                     'network': {'mode': 'isolated', 'netdevId': 'n0'}, 'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'c'*32, 'status': 'starting', 'file': 'c'*32+'/capture.pcap'}))
            peers = []; calls = []
            def monitor(vm, record, command, args=None):
                calls.append(command)
                if command in ['query-chardev', 'qom-list']: return []
                if command == 'chardev-add':
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    peer.connect(args['backend']['data']['addr']['data']['path']); peers.append(peer)
                if command == 'object-add': raise TimeoutError()
                return {}
            try:
                with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'owned_qemu', return_value=True), patch.object(capture, '_peer'), patch.object(capture, 'qmp', side_effect=monitor):
                    capture._worker(root, 'c'*32)
                manifest = json.loads((directory/'manifest.json').read_text())
                self.assertEqual((manifest['status'], manifest['reason']), ('error', 'setup-timeout'))
                self.assertEqual(calls[-2:], ['object-del', 'chardev-remove'])
            finally:
                for peer in peers: peer.close()

    def test_stop_before_worker_scheduled_leaves_owned_stop_flag(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('d'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'd'*32, 'vmId': 'test-owned'}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'd'*32, 'status': 'starting', 'startedAt': capture._now(), 'file': 'd'*32+'/capture.pcap'}))
            capture.stop(self.vm, root, self.state, 'd'*32)
            self.assertTrue((directory/'stop').is_file())

    def test_interrupted_worker_cleanup_never_uses_new_vm_pid(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('e'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'e'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu']}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'objects.json').write_text(json.dumps({'char': True, 'filter': True}))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'e'*32, 'status': 'running', 'startedAt': capture._now(), 'file': 'e'*32+'/capture.pcap'}))
            calls = []
            with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'qmp', side_effect=lambda vm, record, command, args: calls.append(record)):
                result = capture.list_captures(self.vm, root, {'qemu': {'pid': 999, 'start': 'new'}})
            self.assertEqual(result[0]['status'], 'interrupted')
            self.assertEqual(calls, [self.state['qemu'], self.state['qemu']])
            self.assertIsNone(result[0]['sha256'])

    def test_unknown_existing_runtime_socket_is_not_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('d'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'd'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu'],
                     'network': {'mode': 'isolated', 'netdevId': 'n0'}, 'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'd'*32, 'status': 'starting', 'file': 'd'*32+'/capture.pcap'}))
            with patch.object(capture, 'RUNTIME_ROOT', root/'run'):
                runtime = capture._runtime(self.vm, root, 'd'*32); runtime.mkdir(parents=True)
                listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); listener.bind(str(runtime/'mirror.sock'))
                try:
                    with patch.object(capture, 'owned_qemu', return_value=True), patch.object(capture, 'qmp') as monitor:
                        capture._worker(root, 'd'*32)
                    self.assertTrue((runtime/'mirror.sock').exists())
                    monitor.assert_not_called()
                finally: listener.close()

    def test_worker_delayed_until_after_reconciliation_does_not_start(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('d'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'd'*32, 'vmId': 'test-owned', 'qemu': self.state['qemu'],
                     'network': {'mode': 'isolated', 'netdevId': 'n0'}, 'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'd'*32, 'status': 'interrupted', 'file': 'd'*32+'/capture.pcap'}))
            with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'owned_qemu', return_value=True), patch.object(capture, 'qmp') as monitor:
                with self.assertRaises(ValueError): capture._worker(root, 'd'*32)
                monitor.assert_not_called()
            self.assertFalse((root/'run').exists())

    def test_same_directory_replacement_socket_is_not_unlinked(self):
        with tempfile.TemporaryDirectory() as folder:
            runtime = Path(folder)/'runtime'; runtime.mkdir(); location = runtime/'mirror.sock'
            original = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            replacement = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                original.bind(str(location)); directory_stat = runtime.lstat(); socket_stat = location.lstat()
                identity = {'device': directory_stat.st_dev, 'inode': directory_stat.st_ino,
                            'socket': {'device': socket_stat.st_dev, 'inode': socket_stat.st_ino}}
                location.unlink(); replacement.bind(str(location))
                with self.assertRaises(ValueError): capture._remove_socket(runtime, identity)
                self.assertTrue(location.exists())
            finally: original.close(); replacement.close()

    def test_exact_owned_socket_is_removed_with_its_runtime_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            runtime = Path(folder)/'runtime'; runtime.mkdir(); location = runtime/'mirror.sock'
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                listener.bind(str(location)); directory_stat = runtime.lstat(); socket_stat = location.lstat()
                identity = {'device': directory_stat.st_dev, 'inode': directory_stat.st_ino,
                            'socket': {'device': socket_stat.st_dev, 'inode': socket_stat.st_ino}}
                capture._remove_socket(runtime, identity)
                self.assertFalse(runtime.exists())
            finally: listener.close()


class WorkerLifecycleTests(unittest.TestCase):
    def scenario(self, action):
        """Only tempfile-owned UNIX sockets; QMP mutation is a local fixture."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); directory = root/'captures'/('f'*32); directory.mkdir(parents=True)
            owner = {'version': 1, 'captureId': 'f'*32, 'vmId': 'test-owned',
                     'qemu': {'pid': 123, 'start': '456'}, 'network': {'mode': 'isolated', 'netdevId': 'n0'},
                     'options': {'durationSeconds': 5, 'maxBytes': 65536}}
            (directory/'owner.json').write_text(json.dumps(owner))
            (directory/'manifest.json').write_text(json.dumps({'captureId': 'f'*32, 'status': 'starting', 'file': 'f'*32+'/capture.pcap'}))
            calls, peers, threads = [], [], []; live = [action != 'pre-exit']
            if action == 'pre-stop': (directory/'stop').touch()
            def monitor(vm, record, command, args=None):
                calls.append(command)
                if command == 'query-chardev':
                    return [{'label': 'agentos-char-'+'f'*32}] if action == 'duplicate' else []
                if command == 'qom-list': return []
                if command == 'chardev-add':
                    peer = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    peer.connect(args['backend']['data']['addr']['data']['path']); peers.append(peer)
                if command == 'object-add':
                    def control():
                        time.sleep(.06)
                        if action == 'stop': (directory/'stop').touch()
                        if action == 'exit': live[0] = False
                        if action == 'invalid': peers[0].sendall(struct.pack('>I', 0))
                        if action == 'replacement':
                            location = capture._runtime({'id': 'test-owned'}, root, 'f'*32)/'mirror.sock'
                            location.unlink()
                            replacement = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                            replacement.bind(str(location)); peers.append(replacement)
                            (directory/'stop').touch()
                    thread = threading.Thread(target=control); threads.append(thread); thread.start()
                return {}
            before = time.monotonic()
            try:
                with patch.object(capture, 'RUNTIME_ROOT', root/'run'), patch.object(capture, 'owned_qemu', side_effect=lambda *args: live[0]), patch.object(capture, '_peer'), patch.object(capture, 'qmp', side_effect=monitor):
                    capture._worker(root, 'f'*32)
                for thread in threads: thread.join(1)
                elapsed = time.monotonic()-before
                manifest = json.loads((directory/'manifest.json').read_text())
                sockets = list((root/'run'/'captures').glob('*/mirror.sock'))
                self.assertEqual(len(sockets), 1 if action == 'replacement' else 0)
                if action not in {'duplicate', 'pre-stop', 'pre-exit'}: self.assertEqual(calls[-2:], ['object-del', 'chardev-remove'])
                if action in {'pre-stop', 'pre-exit'}:
                    self.assertEqual(calls, [])
                    self.assertFalse((directory/'capture.pcap').exists())
                return manifest, elapsed, calls
            finally:
                for peer in peers: peer.close()

    def test_idle_worker_finishes_at_duration_without_any_client_followup(self):
        manifest, elapsed, _ = self.scenario('idle')
        self.assertEqual((manifest['status'], manifest['reason'], manifest['bytes']), ('completed', 'duration-limit', 24))
        self.assertEqual((manifest['durationSeconds'], manifest['maxBytes']), (5, 65536))
        self.assertGreaterEqual(elapsed, 4.9); self.assertLess(elapsed, 6)

    def test_stop_flag_interrupts_idle_read_and_cleans_resources(self):
        manifest, elapsed, _ = self.scenario('stop')
        self.assertEqual((manifest['status'], manifest['reason']), ('completed', 'stopped'))
        self.assertLess(elapsed, 1)

    def test_pre_setup_stop_is_error_without_claiming_a_capture(self):
        manifest, _, _ = self.scenario('pre-stop')
        self.assertEqual((manifest['status'], manifest['reason'], manifest['bytes'], manifest['sha256']),
                         ('error', 'stopped-before-capture', 0, None))

    def test_pre_setup_vm_exit_is_error_without_claiming_a_capture(self):
        manifest, _, _ = self.scenario('pre-exit')
        self.assertEqual((manifest['status'], manifest['reason'], manifest['bytes'], manifest['sha256']),
                         ('error', 'vm-exited-before-capture', 0, None))

    def test_worker_preserves_replacement_socket_and_reports_cleanup_failure(self):
        manifest, _, _ = self.scenario('replacement')
        self.assertEqual((manifest['status'], manifest['reason']), ('error', 'stopped;socket-cleanup-failed'))

    def test_vm_exit_finishes_capture_without_signalling_guest(self):
        manifest, elapsed, _ = self.scenario('exit')
        self.assertEqual((manifest['status'], manifest['reason']), ('completed', 'vm-exited'))
        self.assertLess(elapsed, 1)

    def test_invalid_stream_is_error_but_removes_its_objects(self):
        manifest, elapsed, _ = self.scenario('invalid')
        self.assertEqual(manifest['status'], 'error')
        self.assertLess(elapsed, 1)

    def test_preexisting_qmp_identifier_is_never_removed_or_reused(self):
        manifest, _, calls = self.scenario('duplicate')
        self.assertEqual(manifest['status'], 'error')
        self.assertNotIn('chardev-add', calls)
        self.assertNotIn('object-del', calls)
        self.assertNotIn('chardev-remove', calls)


if __name__ == '__main__': unittest.main()
