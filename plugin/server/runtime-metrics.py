#!/usr/bin/env python3
"""Read-only counters for an owned Windows-standard QEMU process. No lifecycle calls."""
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import sys
import time

# Importing the fixed runner must not create __pycache__ in a read-only sampler.
sys.dont_write_bytecode = True
PROC_ROOT = Path('/proc')
_runner = None
GUEST_STATES = frozenset(('running', 'paused', 'suspended', 'prelaunch', 'shutdown', 'inmigrate', 'finish-migrate', 'postmigrate', 'restore-vm', 'save-vm', 'watchdog', 'guest-panicked', 'io-error', 'internal-error', 'colo', 'debug'))


class MonitorError(ValueError):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def load_runner():
    global _runner
    if _runner is None:
        spec = importlib.util.spec_from_file_location('agentos_owned_windows_runtime', Path(__file__).with_name('windows11-runner.py'))
        _runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_runner)
    return _runner


def parse_proc_stat(text):
    """Fields 14+15 are CPU ticks, 22 is process start, 24 is RSS in pages."""
    match = re.match(r'^([1-9][0-9]*) \(', text)
    if not match or ')' not in text:
        raise ValueError('invalid process stat')
    fields = text.rsplit(')', 1)[1].split()
    if len(fields) < 22 or len(fields[0]) != 1:
        raise ValueError('incomplete process stat')
    if any(not re.fullmatch(r'[0-9]+', fields[index]) for index in (11, 12, 19, 21)):
        raise ValueError('invalid process counters')
    return {'pid': int(match[1]), 'state': fields[0], 'start': fields[19], 'cpuTicks': int(fields[11]) + int(fields[12]), 'rssPages': int(fields[21])}


def read_stat(pid):
    try:
        result = parse_proc_stat((PROC_ROOT / str(pid) / 'stat').read_text())
        if result['pid'] != pid:
            raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE')
        return result
    except (FileNotFoundError, ProcessLookupError):
        return None
    except (OSError, ValueError):
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE') from None


def stopped(stat, start):
    if stat is None or stat['state'] in ('Z', 'X', 'x'):
        return {'state': 'stopped', 'reason': 'PROCESS_EXITED'}
    if stat['start'] != start:
        return {'state': 'stopped', 'reason': 'PROCESS_IDENTITY_CHANGED'}
    return None


def argument(command, name):
    if command.count(name) != 1:
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    index = command.index(name)
    if index + 1 >= len(command):
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    return command[index + 1]


def query_guest_state(vm):
    """Only query-status; missing/busy QMP never erases an owned process measurement."""
    deadline = time.monotonic() + 0.75
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(0.75)
            client.connect(str(load_runner().RUNTIME_ROOT / vm['id'] / 'qmp.sock'))
            with client.makefile('rwb', buffering=0) as stream:
                def reply():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError('QMP sample deadline')
                    client.settimeout(remaining)
                    line = stream.readline(65536)
                    if not line.endswith(b'\n'):
                        raise ValueError('incomplete QMP response')
                    value = json.loads(line)
                    if not isinstance(value, dict):
                        raise ValueError('invalid QMP response')
                    return value
                if 'QMP' not in reply():
                    return None
                for execute in ('qmp_capabilities', 'query-status'):
                    stream.write((json.dumps({'execute': execute}) + '\n').encode())
                    for _ in range(16):
                        message = reply()
                        if 'error' in message:
                            return None
                        if 'return' in message:
                            break
                    else:
                        return None
                payload = message.get('return')
                state = payload.get('status') if isinstance(payload, dict) else None
                return state if isinstance(state, str) and state in GUEST_STATES else None
    except (OSError, ValueError, TypeError):
        return None


def sample(request):
    runner = load_runner()
    if not isinstance(request, dict):
        raise MonitorError('RUNTIME_CONFIG_INVALID')
    token = request.get('ownerToken')
    if not isinstance(token, str) or not re.fullmatch(r'[a-f0-9]{64}', token):
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    marker = runner.HOST_ROOT / 'owner.json'
    try:
        if marker.is_symlink() or not hmac.compare_digest(json.loads(marker.read_text()).get('token', ''), token):
            raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    except (OSError, ValueError, TypeError, AttributeError):
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH') from None
    vm = request.get('vm')
    try:
        runner.validate_vm(vm, require_images=False)
    except (ValueError, TypeError):
        raise MonitorError('RUNTIME_CONFIG_INVALID') from None
    if not Path(vm['metaDir']).exists():
        return {'state': 'stopped', 'reason': 'VM_NOT_STARTED'}
    try:
        root = runner.ensure_metadata(vm, token, create=False)
        if (root / 'state.json').is_symlink() or (root / '.agentos-standard.json').is_symlink():
            raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
        state = runner.read_state(root)
    except (OSError, ValueError, TypeError):
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH') from None
    if not isinstance(state, dict):
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE')
    record = state.get('qemu')
    if record is None:
        return {'state': 'stopped', 'reason': 'VM_NOT_STARTED'}
    if not isinstance(record, dict) or type(record.get('pid')) is not int or record['pid'] <= 0 or not isinstance(record.get('start'), str) or not re.fullmatch(r'[0-9]+', record['start']):
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE')
    pid, start = record['pid'], record['start']
    first = read_stat(pid)
    ended = stopped(first, start)
    if ended:
        return ended
    try:
        command = (PROC_ROOT / str(pid) / 'cmdline').read_bytes().decode('utf-8', errors='surrogateescape').rstrip('\0').split('\0')
    except (FileNotFoundError, ProcessLookupError):
        return {'state': 'stopped', 'reason': 'PROCESS_EXITED'}
    except OSError:
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE') from None
    # Linux briefly clears cmdline during process exit before marking it a zombie.
    if command == ['']:
        return {'state': 'stopped', 'reason': 'PROCESS_EXITED'}
    if Path(command[0]).name != 'qemu-system-x86_64' or argument(command, '-name') != f"AgentOS-Windows11-{vm['id']}":
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    if vm.get('uuid') and argument(command, '-uuid') != vm['uuid']:
        raise MonitorError('RUNTIME_OWNERSHIP_MISMATCH')
    allocated = argument(command, '-smp').split(',', 1)[0]
    configured = argument(command, '-m')
    if not re.fullmatch(r'[1-9][0-9]*', allocated) or not re.fullmatch(r'[1-9][0-9]*', configured):
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE')
    # Re-check the same process after cmdline access to reject exit/reuse races.
    current = read_stat(pid)
    ended = stopped(current, start)
    if ended:
        return ended
    guest_state = query_guest_state(vm)
    # The bounded QMP query can race process exit; only keep counters for the same PID incarnation.
    current = read_stat(pid)
    ended = stopped(current, start)
    if ended:
        return ended
    try:
        boot = (PROC_ROOT / 'sys/kernel/random/boot_id').read_text().strip()
        if not re.fullmatch(r'[a-fA-F0-9-]{36}', boot):
            raise ValueError('invalid boot identity')
        ticks_per_second, page_size = os.sysconf('SC_CLK_TCK'), os.sysconf('SC_PAGE_SIZE')
        if ticks_per_second <= 0 or page_size <= 0:
            raise ValueError('invalid counter units')
        return {
            'state': 'running',
            'guestState': guest_state,
            'processKey': hashlib.sha256(f'{boot}:{pid}:{start}'.encode()).hexdigest(),
            'cpuTimeMs': current['cpuTicks'] * 1000 / ticks_per_second,
            'monotonicMs': time.monotonic_ns() / 1_000_000,
            'hostResidentBytes': current['rssPages'] * page_size,
            'allocatedCpus': int(allocated),
            'configuredMb': int(configured)
        }
    except (OSError, ValueError):
        raise MonitorError('RUNTIME_SAMPLE_UNAVAILABLE') from None


if __name__ == '__main__':
    try:
        request = json.loads(sys.stdin.read(128 * 1024))
        print(json.dumps({'ok': True, 'result': sample(request)}))
    except Exception as error:
        # Never echo paths, tokens, state records or raw exception messages to callers.
        print(json.dumps({'ok': False, 'code': error.code if isinstance(error, MonitorError) else 'RUNTIME_SAMPLE_UNAVAILABLE'}))
        sys.exit(1)
