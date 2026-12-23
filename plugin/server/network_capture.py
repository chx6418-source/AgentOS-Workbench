#!/usr/bin/env python3
"""Owner-VM Ethernet mirror collector; stdlib only, no Host interface access.

QEMU wire format: net/filter-mirror.c sends a big-endian uint32 packet
length followed by the Ethernet frame when vnet_hdr_support is false.
The stream is receive-only. Closing it precedes all QMP cleanup so a dead
consumer cannot retain a connected, undrained socket. QEMU's write_all
transport can briefly backpressure a slow connected collector.
"""
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import struct
import subprocess
import sys
import time

RUNTIME_ROOT = Path('/run/agentos-host')
ACTIVE = {'starting', 'running', 'stopping'}
FIELDS = ('captureId', 'status', 'bytes', 'packets', 'startedAt', 'finishedAt',
          'reason', 'sha256', 'file', 'networkMode', 'durationSeconds', 'maxBytes')


def safe_path(path):
    """Reject symlinks in every existing component, including ancestors."""
    path = Path(os.path.abspath(path))
    for item in [*reversed(path.parents), path]:
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode):
            raise ValueError('Capture paths cannot contain symbolic links')
    return path


def _read_json(path):
    safe_path(path)
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(fd, 'r', encoding='utf-8') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 16384:
            raise ValueError('Invalid capture metadata')
        return json.load(stream)


def _exclusive(path, value=None):
    safe_path(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as stream:
        if value is not None:
            json.dump(value, stream, separators=(',', ':'))


def _write_json(path, value):
    temporary = path.with_name('.'+path.name+'.'+secrets.token_hex(8))
    _exclusive(temporary, value)
    try:
        safe_path(path)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _validate_vm(vm):
    if not isinstance(vm, dict) or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,63}', str(vm.get('id', ''))):
        raise ValueError('Invalid VM identity')


def process_start(pid):
    try:
        fields = Path(f'/proc/{int(pid)}/stat').read_text().rsplit(')', 1)[1].split()
        return None if fields[0] in ['Z', 'X'] else fields[19]
    except (OSError, ValueError, TypeError, IndexError):
        return None


def process_command(pid):
    try:
        return Path(f'/proc/{int(pid)}/cmdline').read_bytes().split(b'\0')
    except (OSError, ValueError, TypeError):
        return []


def owned_qemu(vm, record):
    if not isinstance(record, dict) or type(record.get('pid')) is not int or record['pid'] <= 0:
        return False
    if not record.get('start') or process_start(record['pid']) != record['start']:
        return False
    command = process_command(record['pid'])
    expected = ('AgentOS-Windows11-'+vm['id']).encode()
    names = [command[index+1] for index, value in enumerate(command[:-1]) if value == b'-name']
    return bool(command and Path(os.fsdecode(command[0])).name == 'qemu-system-x86_64' and names == [expected])


def _peer(client, pid):
    if not hasattr(socket, 'SO_PEERCRED'):
        raise ValueError('Linux peer credentials required')
    actual, _, _ = struct.unpack('3i', client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if actual != pid:
        raise ValueError('QEMU socket peer identity mismatch')


def qmp(vm, record, command, arguments=None):
    _validate_vm(vm)
    if not owned_qemu(vm, record):
        raise ValueError('QEMU process identity mismatch')
    location = safe_path(RUNTIME_ROOT / vm['id'] / 'qmp.sock')
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(3)
        client.connect(str(location))
        _peer(client, record['pid'])
        with client.makefile('rwb', buffering=0) as stream:
            deadline = time.monotonic() + 3
            def reply():
                while time.monotonic() < deadline:
                    client.settimeout(max(.001, deadline - time.monotonic()))
                    line = stream.readline(65537)
                    if not line or len(line) > 65536:
                        raise ValueError('Invalid QMP response')
                    value = json.loads(line)
                    if 'error' in value:
                        raise ValueError('QMP command rejected')
                    if 'return' in value or 'QMP' in value:
                        return value
                raise TimeoutError('QMP deadline')
            if 'QMP' not in reply():
                raise ValueError('Invalid QMP greeting')
            for item in [{'execute': 'qmp_capabilities'}, {'execute': command, **({'arguments': arguments} if arguments is not None else {})}]:
                if not owned_qemu(vm, record):
                    raise ValueError('QEMU process identity mismatch')
                stream.write((json.dumps(item)+'\n').encode())
                result = reply()
            return result['return']


class PcapWriter:
    def __init__(self, stream, max_bytes):
        if type(max_bytes) is not int or max_bytes < 24:
            raise ValueError('Invalid PCAP bound')
        self.stream, self.max_bytes = stream, max_bytes
        self.bytes, self.packets = 0, 0
        self.digest = hashlib.sha256()
        self._write(struct.pack('<IHHIIII', 0xa1b2c3d4, 2, 4, 0, 0, 65535, 1))

    def _write(self, data):
        offset = self.bytes
        try:
            written = self.stream.write(data)
            if written != len(data):
                raise OSError('Incomplete capture write')
        except BaseException:
            self.stream.seek(offset)
            self.stream.truncate(offset)
            raise
        self.bytes += len(data)
        self.digest.update(data)

    def packet(self, data, timestamp=None):
        if not 14 <= len(data) <= 65535:
            raise ValueError('Invalid Ethernet frame length')
        if self.bytes + 16 + len(data) > self.max_bytes:
            return False
        timestamp = time.time() if timestamp is None else timestamp
        seconds = int(timestamp)
        self._write(struct.pack('<IIII', seconds, int((timestamp-seconds)*1000000), len(data), len(data)) + data)
        self.packets += 1
        return True


def read_frame(client, deadline, check=None):
    def read_exact(count):
        data = bytearray()
        while len(data) < count:
            if check:
                check()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Capture duration reached')
            client.settimeout(min(.2, remaining))
            try:
                part = client.recv(count-len(data))
            except socket.timeout:
                continue
            if not part:
                raise EOFError('Mirror disconnected')
            data.extend(part)
        return bytes(data)
    size = struct.unpack('>I', read_exact(4))[0]
    if not 14 <= size <= 65535:
        raise ValueError('Invalid mirror frame length')
    return read_exact(size)


def _options(options):
    if options is None:
        options = {}
    if not isinstance(options, dict) or set(options) - {'durationSeconds', 'maxBytes'}:
        raise ValueError('Unsupported capture options')
    duration, size = options.get('durationSeconds', 60), options.get('maxBytes', 16*1024*1024)
    if type(duration) is not int or not 5 <= duration <= 900:
        raise ValueError('Capture duration must be 5-900 seconds')
    if type(size) is not int or not 65536 <= size <= 128*1024*1024:
        raise ValueError('Capture size must be 64 KiB-128 MiB')
    return {'durationSeconds': duration, 'maxBytes': size}


def _directory(vm, root, capture_id):
    _validate_vm(vm)
    if not re.fullmatch(r'[a-f0-9]{32}', str(capture_id)):
        raise ValueError('Invalid capture ID')
    directory = safe_path(Path(root) / 'captures' / capture_id)
    owner = _read_json(directory / 'owner.json')
    if owner.get('vmId') != vm['id'] or owner.get('captureId') != capture_id or owner.get('version') != 1:
        raise ValueError('Capture ownership mismatch')
    return directory, owner


def _manifest(directory, owner):
    value = _read_json(directory / 'manifest.json')
    if value.get('captureId') != owner['captureId'] or value.get('file') != owner['captureId']+'/capture.pcap':
        raise ValueError('Capture manifest ownership mismatch')
    return {key: value.get(key) for key in FIELDS}


def _runtime(vm, root, capture_id):
    digest = hashlib.sha256((str(safe_path(root))+'\0'+vm['id']+'\0'+capture_id).encode()).hexdigest()[:24]
    return safe_path(RUNTIME_ROOT / 'captures' / digest)


def _worker_alive(directory, owner):
    try:
        worker = _read_json(directory / 'worker.json')
    except FileNotFoundError:
        return False
    if worker.get('captureId') != owner['captureId'] or type(worker.get('pid')) is not int:
        return False
    return (process_start(worker['pid']) == worker.get('start') and worker.get('start') is not None
            and str(Path(__file__).absolute()).encode() in process_command(worker['pid'])
            and owner['captureId'].encode() in process_command(worker['pid']))


def cleanup(vm, record, capture_id, filter_added, char_added):
    errors = []
    for present, command, identifier, reason in [
            (filter_added, 'object-del', 'agentos-cap-'+capture_id, 'filter-cleanup-failed'),
            (char_added, 'chardev-remove', 'agentos-char-'+capture_id, 'chardev-cleanup-failed')]:
        if present:
            try:
                qmp(vm, record, command, {'id': identifier})
            except (OSError, ValueError, EOFError, TimeoutError):
                # VM exit means its objects have already disappeared; no other
                # process/socket may be touched to recover them.
                if owned_qemu(vm, record):
                    errors.append(reason)
    return errors


def start(vm, root, state, network, options=None):
    _validate_vm(vm)
    options = _options(options)
    if not isinstance(network, dict) or network.get('verified') is not True or network.get('mode') not in {'isolated', 'internet'}:
        raise ValueError('Verified effective VM network required')
    if not isinstance(network.get('netdevId'), str) or not re.fullmatch(r'[#a-zA-Z0-9_.-]{1,96}', network['netdevId']):
        raise ValueError('Verified VM netdev identity required')
    record = state.get('qemu')
    if not owned_qemu(vm, record):
        raise ValueError('QEMU process identity mismatch')
    root = safe_path(root)
    captures = safe_path(root / 'captures')
    captures.mkdir(mode=0o700, exist_ok=True)
    # The caller owns vm_lock. An interrupted previous worker is reconciled
    # before starting; simultaneous active captures for the same VM are refused.
    if any(item['status'] in ACTIVE for item in list_captures(vm, root, state)):
        raise ValueError('This VM already has an active capture')
    capture_id = secrets.token_hex(16)
    directory = captures / capture_id
    directory.mkdir(mode=0o700)
    owner = {'version': 1, 'captureId': capture_id, 'vmId': vm['id'],
             'qemu': {'pid': record['pid'], 'start': record['start']},
             'network': {'mode': network['mode'], 'netdevId': network['netdevId']}, 'options': options}
    manifest = {'captureId': capture_id, 'status': 'starting', 'bytes': 0, 'packets': 0,
                'startedAt': _now(), 'finishedAt': None, 'reason': None, 'sha256': None,
                'file': capture_id+'/capture.pcap', 'networkMode': network['mode'], **options}
    _exclusive(directory / 'owner.json', owner)
    _exclusive(directory / 'manifest.json', manifest)
    try:
        subprocess.Popen([sys.executable, str(Path(__file__).absolute()), '--worker', str(root), capture_id],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         close_fds=True, start_new_session=True)
    except OSError:
        manifest.update(status='error', reason='worker-launch-failed', finishedAt=_now())
        _write_json(directory/'manifest.json', manifest)
        return manifest
    deadline = time.monotonic()+10
    while time.monotonic() < deadline:
        manifest = _manifest(directory, owner)
        if manifest['status'] != 'starting':
            return manifest
        time.sleep(.05)
    # A slow QMP setup must still terminate autonomously after client exit.
    if not (directory/'stop').exists():
        _exclusive(directory/'stop')
    return _manifest(directory, owner)


def stop(vm, root, state, capture_id):
    directory, owner = _directory(vm, root, capture_id)
    manifest = _manifest(directory, owner)
    if manifest['status'] not in ACTIVE:
        return manifest
    # The exclusive capture directory authorizes its stop flag even before
    # the detached worker is scheduled. Never signal a supplied PID/guest.
    if not (directory/'stop').exists():
        _exclusive(directory/'stop')
    deadline = time.monotonic()+8
    while _worker_alive(directory, owner) and time.monotonic() < deadline:
        manifest = _manifest(directory, owner)
        if manifest['status'] not in ACTIVE:
            return manifest
        time.sleep(.05)
    return _reconcile(vm, root, directory, owner)


def _reconcile(vm, root, directory, owner):
    manifest = _manifest(directory, owner)
    if manifest['status'] not in ACTIVE or _worker_alive(directory, owner):
        return manifest
    # Acquire the worker lifetime lock before declaring interruption. This
    # closes the spawn -> worker.json initialization race without trusting PID.
    import fcntl
    lock = safe_path(directory/'worker.lock')
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(fd, 'rb') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return manifest
        if _worker_alive(directory, owner):
            return _manifest(directory, owner)
        # A newly spawned worker can be scheduled later; do not recover its
        # initial manifest during the bounded readiness window.
        started = datetime.datetime.fromisoformat(manifest['startedAt']).timestamp()
        if manifest['status'] == 'starting' and time.time()-started < 12:
            return manifest
        flags = {'filter': False, 'char': False}
        if (directory/'objects.json').exists():
            flags = _read_json(directory/'objects.json')
        errors = cleanup(vm, owner['qemu'], owner['captureId'], flags.get('filter'), flags.get('char'))
        runtime = _runtime(vm, root, owner['captureId'])
        if (directory/'runtime.json').exists():
            try:
                _remove_socket(runtime, _read_json(directory/'runtime.json'))
            except (OSError, ValueError):
                errors.append('socket-cleanup-failed')
        manifest.update(status='interrupted', reason=';'.join(['worker-interrupted']+errors), finishedAt=_now(), sha256=None)
        # A killed process can leave a partially written record. Never export
        # an interrupted file as a completed capture or claim a complete hash.
        _write_json(directory/'manifest.json', manifest)
        return manifest


def list_captures(vm, root, state):
    _validate_vm(vm)
    captures = safe_path(Path(root)/'captures')
    if not captures.exists():
        return []
    result, identifiers = [], set()
    for item in captures.iterdir():
        journal_name = re.fullmatch(r'\.delete-([a-f0-9]{32})\.json', item.name)
        if journal_name:
            identifiers.add(journal_name[1])
        elif re.fullmatch(r'\.delete-[a-f0-9]{32}\.[a-f0-9]{16}\.tmp', item.name):
            continue  # Uncommitted journal; no capture files have been unlinked.
        elif re.fullmatch(r'[a-f0-9]{32}', item.name):
            identifiers.add(item.name)
        else:
            raise ValueError('Unknown entry in capture directory')
    for capture_id in sorted(identifiers):
        pending = _delete_journal(vm, root, capture_id)
        if pending:
            result.append({**pending['manifest'], 'status': 'interrupted', 'reason': 'capture-delete-interrupted',
                           'bytes': None, 'packets': None, 'sha256': None})
        else:
            directory, owner = _directory(vm, root, capture_id)
            result.append(_reconcile(vm, root, directory, owner))
    return result


def _delete_journal(vm, root, capture_id):
    _validate_vm(vm)
    if not re.fullmatch(r'[a-f0-9]{32}', str(capture_id)):
        raise ValueError('Invalid capture ID')
    try:
        value = _read_json(safe_path(Path(root)/'captures'/('.delete-'+capture_id+'.json')))
    except FileNotFoundError:
        return None
    if (not isinstance(value, dict) or value.get('version') != 1 or value.get('confirmed') is not True
            or value.get('vmId') != vm['id'] or value.get('captureId') != capture_id):
        raise ValueError('Capture deletion journal ownership mismatch')
    owner, manifest = value.get('owner'), value.get('manifest')
    if (not isinstance(owner, dict) or owner.get('version') != 1 or owner.get('vmId') != vm['id'] or owner.get('captureId') != capture_id
            or not isinstance(manifest, dict) or manifest.get('captureId') != capture_id or manifest.get('file') != capture_id+'/capture.pcap'
            or manifest.get('status') not in {'completed', 'error', 'interrupted'}):
        raise ValueError('Invalid capture deletion journal')
    return value


def _commit_delete_journal(directory, vm, owner, manifest):
    capture_id = owner['captureId']
    target = safe_path(directory.parent/('.delete-'+capture_id+'.json'))
    temporary = target.with_name('.delete-'+capture_id+'.'+secrets.token_hex(8)+'.tmp')
    value = {'version': 1, 'confirmed': True, 'vmId': vm['id'], 'captureId': capture_id,
             'owner': owner, 'manifest': manifest}
    fd = os.open(safe_path(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(value, stream); stream.flush(); os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)


def _delete_inventory(fd):
    allowed = {'owner.json', 'manifest.json', 'worker.json', 'worker.lock',
               'objects.json', 'runtime.json', 'capture.pcap', 'stop'}
    result = {}
    for name in os.listdir(fd):
        if name not in allowed and not re.fullmatch(r'\.(manifest|objects|runtime)\.json\.[a-f0-9]{16}', name):
            raise ValueError('抓包目录存在未知文件，未删除')
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('抓包目录存在链接或非普通文件，未删除')
        result[name] = info
    return result


class CaptureActiveError(ValueError):
    """The record is still active. Deletion must never stop its worker."""


def _require_final_capture(manifest):
    if manifest['status'] in ACTIVE:
        raise CaptureActiveError('抓包仍在采集，已跳过且未停止')
    if manifest['status'] not in {'completed', 'error', 'interrupted'}:
        raise ValueError('抓包状态未知，未删除')


def delete_many(vm, root, state, capture_ids, confirm=False):
    """Caller holds vm_lock. Validate all IDs first; report each independent outcome."""
    _validate_vm(vm)
    if confirm is not True:
        raise ValueError('请确认永久删除所选抓包及原始 PCAP')
    if (not isinstance(capture_ids, list) or not 1 <= len(capture_ids) <= 100
            or any(not isinstance(cid, str) or not re.fullmatch(r'[a-f0-9]{32}', cid) for cid in capture_ids)
            or len(set(capture_ids)) != len(capture_ids)):
        raise ValueError('请提供 1–100 个互不重复的有效抓包 ID')
    result = {'id': vm['id'], 'requested': len(capture_ids), 'deleted': 0, 'skipped': 0,
              'failed': 0, 'bytesDeleted': 0, 'results': []}
    for capture_id in capture_ids:
        try:
            deleted = delete_capture(vm, root, state, capture_id, True)
            item = {'captureId': capture_id, 'status': 'deleted', 'bytesDeleted': deleted['bytesDeleted']}
            result['bytesDeleted'] += deleted['bytesDeleted']
        except CaptureActiveError as error:
            item = {'captureId': capture_id, 'status': 'skipped', 'code': 'CAPTURE_ACTIVE', 'message': str(error)}
        except FileNotFoundError:
            item = {'captureId': capture_id, 'status': 'failed', 'code': 'CAPTURE_NOT_FOUND',
                    'message': '抓包或归属记录不存在，请刷新列表核对'}
        except Exception as error:
            item = {'captureId': capture_id, 'status': 'failed', 'code': 'CAPTURE_DELETE_FAILED', 'message': str(error)[:320]}
        result[item['status']] += 1
        result['results'].append(item)
    return result


def delete_capture(vm, root, state, capture_id, confirm=False):
    """Caller holds vm_lock. Delete only a final owned capture, never exports."""
    import fcntl
    if confirm is not True:
        raise ValueError('请确认永久删除这条抓包及原始 PCAP')
    pending = _delete_journal(vm, root, capture_id)
    directory = safe_path(Path(root)/'captures'/capture_id)
    marker = safe_path(directory.parent/('.delete-'+capture_id+'.json'))
    if pending:
        owner, manifest = pending['owner'], pending['manifest']
        if not directory.exists():
            marker.unlink()
            return {'id': vm['id'], 'captureId': capture_id, 'deleted': True, 'bytesDeleted': 0}
        if (directory/'owner.json').exists() and _read_json(directory/'owner.json') != owner:
            raise ValueError('抓包记录与删除记录归属不同，未删除')
        if (directory/'manifest.json').exists():
            _require_final_capture(_manifest(directory, owner))
    else:
        directory, owner = _directory(vm, root, capture_id)
        manifest = _manifest(directory, owner)
    _require_final_capture(manifest)
    with contextlib.ExitStack() as stack:
        parent = os.open(safe_path(directory.parent), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, parent)
        fd = os.open(capture_id, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        stack.callback(os.close, fd)
        identity = os.fstat(fd)
        _delete_inventory(fd)  # Validate every entry before even creating a lock.
        lock = os.open('worker.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        stack.callback(os.close, lock)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise CaptureActiveError('抓包进程仍在工作，已跳过且未停止') from None
        if _worker_alive(directory, owner):
            raise CaptureActiveError('抓包进程仍在工作，已跳过且未停止')
        files = _delete_inventory(fd)
        record = owner.get('qemu')
        if owned_qemu(vm, record):
            objects = qmp(vm, record, 'qom-list', {'path': '/objects'})
            chars = qmp(vm, record, 'query-chardev')
            has_filter = any(item.get('name') == 'agentos-cap-'+capture_id for item in objects)
            has_char = any(item.get('label') == 'agentos-char-'+capture_id for item in chars)
            journal = _read_json(directory/'objects.json') if 'objects.json' in files else {}
            if (has_filter and journal.get('filter') is not True) or (has_char and journal.get('char') is not True):
                raise ValueError('存在未能确认归属的抓包对象，未删除')
            if cleanup(vm, record, capture_id, has_filter, has_char):
                raise ValueError('抓包通道清理未完成，记录已保留')
        runtime = _runtime(vm, root, capture_id)
        if runtime.exists():
            if 'runtime.json' not in files:
                raise ValueError('抓包通道归属缺失，未删除')
            _remove_socket(runtime, _read_json(directory/'runtime.json'))
            if runtime.exists():
                raise ValueError('抓包通道清理未完成，记录已保留')
        if not pending:
            _commit_delete_journal(directory, vm, owner, manifest)
        # All paths were resolved inside this exact capture. Use directory FDs
        # and individual unlinks; never recurse or follow a caller-supplied path.
        order = (['capture.pcap'] if 'capture.pcap' in files else [])
        order += sorted(set(files)-{'capture.pcap', 'owner.json', 'manifest.json', 'worker.lock'})
        order += [name for name in ['manifest.json', 'owner.json', 'worker.lock'] if name in files]
        try:
            for name in order:
                before, now = files[name], os.stat(name, dir_fd=fd, follow_symlinks=False)
                if (before.st_dev, before.st_ino, before.st_size) != (now.st_dev, now.st_ino, now.st_size) or not stat.S_ISREG(now.st_mode) or now.st_nlink != 1:
                    raise ValueError('抓包文件在删除期间发生变化，已停止')
                os.unlink(name, dir_fd=fd)
            actual = os.stat(capture_id, dir_fd=parent, follow_symlinks=False)
            if (actual.st_dev, actual.st_ino) != (identity.st_dev, identity.st_ino):
                raise ValueError('抓包目录在删除期间发生变化，已停止')
            os.rmdir(capture_id, dir_fd=parent)
            # The journal is outside the record directory and is removed last.
            # Even a hard exit after rmdir leaves enough ownership for retry.
            marker.unlink()
        except BaseException:
            # Keep a retryable record if a later metadata unlink/rmdir fails.
            # Exclusive writes cannot overwrite a replacement file.
            for name, value in [('owner.json', owner), ('manifest.json', manifest)]:
                try:
                    restore = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                    with os.fdopen(restore, 'w', encoding='utf-8') as stream:
                        json.dump(value, stream)
                except OSError:
                    pass
            raise
    return {'id': vm['id'], 'captureId': capture_id, 'deleted': True,
            'bytesDeleted': files['capture.pcap'].st_size if 'capture.pcap' in files else 0}


def _remove_socket(runtime, identity):
    try:
        info = safe_path(runtime).lstat()
    except FileNotFoundError:
        return
    if (not stat.S_ISDIR(info.st_mode) or not isinstance(identity, dict)
            or identity.get('device') != info.st_dev or identity.get('inode') != info.st_ino):
        raise ValueError('Capture runtime ownership mismatch')
    location = safe_path(runtime/'mirror.sock')
    try:
        socket_info = location.lstat()
        if (stat.S_ISSOCK(socket_info.st_mode)
                and identity.get('socket') == {'device': socket_info.st_dev, 'inode': socket_info.st_ino}):
            location.unlink()
        else:
            raise ValueError('Unexpected capture runtime entry')
    except FileNotFoundError:
        pass
    with contextlib.suppress(FileNotFoundError, OSError):
        runtime.rmdir()


class CaptureStopped(Exception):
    pass


def _worker(root, capture_id):
    import fcntl
    root = safe_path(root)
    owner = _read_json(root/'captures'/capture_id/'owner.json')
    vm = {'id': owner.get('vmId')}
    directory, owner = _directory(vm, root, capture_id)
    lockfd = os.open(safe_path(directory/'worker.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lockfd, 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        manifest = _manifest(directory, owner)
        if manifest['status'] != 'starting':
            raise ValueError('Capture is no longer awaiting a worker')
        if (directory/'worker.json').exists():
            raise ValueError('Capture worker already initialized')
        _exclusive(directory/'worker.json', {'captureId': capture_id, 'pid': os.getpid(), 'start': process_start(os.getpid())})
        runtime = _runtime(vm, root, capture_id)
        runtime_identity = None
        listener = client = stream = writer = None
        char_added = filter_added = False
        collecting = False
        reason, status = 'worker-error', 'error'
        options = _options(owner['options'])
        deadline = time.monotonic()+options['durationSeconds']
        def check():
            if (directory/'stop').exists():
                safe_path(directory/'stop')
                raise CaptureStopped()
            if not owned_qemu(vm, owner['qemu']):
                raise ProcessLookupError('VM exited')
        try:
            check()
            safe_path(runtime.parent).mkdir(mode=0o700, parents=True, exist_ok=True)
            runtime.mkdir(mode=0o700)
            runtime_stat = runtime.lstat()
            runtime_identity = {'device': runtime_stat.st_dev, 'inode': runtime_stat.st_ino}
            _exclusive(directory/'runtime.json', runtime_identity)
            location = runtime/'mirror.sock'
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(str(location))
            socket_stat = location.lstat()
            runtime_identity['socket'] = {'device': socket_stat.st_dev, 'inode': socket_stat.st_ino}
            _write_json(directory/'runtime.json', runtime_identity)
            os.chmod(location, 0o600); listener.listen(1)
            fd = os.open(safe_path(directory/'capture.pcap'), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            stream = os.fdopen(fd, 'w+b', buffering=0)
            writer = PcapWriter(stream, options['maxBytes'])
            existing_chars = qmp(vm, owner['qemu'], 'query-chardev')
            existing_objects = qmp(vm, owner['qemu'], 'qom-list', {'path': '/objects'})
            if (any(item.get('label') == 'agentos-char-'+capture_id for item in existing_chars)
                    or any(item.get('name') == 'agentos-cap-'+capture_id for item in existing_objects)):
                raise ValueError('Duplicate capture QMP identity')
            # Journal intent before QMP mutation, to recover an abrupt worker
            # exit in the narrow command/reply window. Random IDs are exclusive.
            _write_json(directory/'objects.json', {'char': True, 'filter': False})
            char_added = True
            qmp(vm, owner['qemu'], 'chardev-add', {'id': 'agentos-char-'+capture_id, 'backend': {'type': 'socket', 'data': {'addr': {'type': 'unix', 'data': {'path': str(location)}}, 'server': False}}})
            listener.settimeout(min(3, max(.001, deadline-time.monotonic())))
            client, _ = listener.accept()
            _peer(client, owner['qemu']['pid'])
            _write_json(directory/'objects.json', {'char': True, 'filter': True})
            filter_added = True
            qmp(vm, owner['qemu'], 'object-add', {'qom-type': 'filter-mirror', 'id': 'agentos-cap-'+capture_id, 'netdev': owner['network']['netdevId'], 'queue': 'all', 'outdev': 'agentos-char-'+capture_id, 'vnet_hdr_support': False})
            collecting = True
            manifest.update(status='running', bytes=writer.bytes)
            _write_json(directory/'manifest.json', manifest)
            next_report = time.monotonic()+.5
            while True:
                check()
                frame = read_frame(client, deadline, check)
                if time.monotonic() >= deadline:
                    raise TimeoutError()
                if not writer.packet(frame):
                    status, reason = 'completed', 'size-limit'; break
                if writer.max_bytes - writer.bytes < 30:
                    status, reason = 'completed', 'size-limit'; break
                if time.monotonic() >= next_report:
                    manifest.update(bytes=writer.bytes, packets=writer.packets)
                    _write_json(directory/'manifest.json', manifest)
                    next_report = time.monotonic()+.5
        except CaptureStopped:
            status, reason = ('completed', 'stopped') if collecting else ('error', 'stopped-before-capture')
        except TimeoutError:
            status, reason = 'completed' if collecting else 'error', 'duration-limit' if collecting else 'setup-timeout'
        except ProcessLookupError:
            status, reason = ('completed', 'vm-exited') if collecting else ('error', 'vm-exited-before-capture')
        except EOFError:
            status, reason = 'error', 'mirror-disconnected'
        except ValueError:
            status, reason = 'error', 'capture-validation-failed'
        except OSError:
            status, reason = 'error', 'capture-io-failed'
        finally:
            # Close first: a dead reader must not leave a connected stream.
            if client: client.close()
            if listener: listener.close()
            errors = cleanup(vm, owner['qemu'], capture_id, filter_added, char_added)
            if runtime_identity is not None:
                try:
                    _remove_socket(runtime, runtime_identity)
                except (OSError, ValueError):
                    errors.append('socket-cleanup-failed')
            if stream:
                stream.close()
            if errors:
                status = 'error'; reason += ';'+';'.join(errors)
            manifest.update(status=status, reason=reason, finishedAt=_now(),
                            bytes=writer.bytes if writer else 0, packets=writer.packets if writer else 0,
                            sha256=writer.digest.hexdigest() if writer else None, **options)
            _write_json(directory/'manifest.json', manifest)


if __name__ == '__main__':
    if len(sys.argv) != 4 or sys.argv[1] != '--worker' or not re.fullmatch(r'[a-f0-9]{32}', sys.argv[3]):
        raise SystemExit(2)
    _worker(sys.argv[2], sys.argv[3])
