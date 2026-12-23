#!/usr/bin/env python3
"""Fixed Owner-only WSL service for real Secure Boot + TPM2 hardware. No shell."""
import hashlib
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import tempfile
import secrets
import base64
import struct
import zlib

sys.path.insert(0,str(Path(__file__).resolve().parent))
import windows11_network

HOST_ROOT = Path('/var/lib/agentos-host')
FIRMWARE = Path('/usr/share/OVMF')
RUNTIME_ROOT = Path('/run/agentos-host')

def write_json(file, value):
    with tempfile.NamedTemporaryFile(mode='w', prefix=file.name+'.', suffix='.tmp', dir=file.parent, delete=False, encoding='utf-8') as stream:
        json.dump(value, stream)
        temporary = Path(stream.name)
    try:
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)

@contextlib.contextmanager
def vm_lock(vm, wait_seconds=0):
    root = RUNTIME_ROOT / 'locks'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (root / (vm['id']+'.lock')).open('a') as lock:
        deadline = time.monotonic() + wait_seconds
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError('此虚拟机正在执行其它操作，请等待完成后重试')
                time.sleep(min(.05, remaining))
        yield

def process_start(pid):
    try:
        fields = Path(f'/proc/{int(pid)}/stat').read_text().rsplit(')', 1)[1].split()
        return None if fields[0] in ['Z', 'X'] else fields[19]
    except (OSError, ValueError, IndexError):
        return None

def process_matches(record, expected):
    if not record or not record.get('pid') or not record.get('start') or process_start(record['pid']) != record.get('start'):
        return False
    try:
        command = Path(f"/proc/{int(record['pid'])}/cmdline").read_bytes().split(b'\0')
        return expected.encode() in command
    except OSError:
        return False

def validate_vm(vm, require_images=True):
    if not isinstance(vm, dict) or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,63}', str(vm.get('id', ''))):
        raise ValueError('虚拟机 ID 非法')
    for key in ['diskFile', 'metaDir']:
        value = vm.get(key)
        if not isinstance(value, str) or not value.startswith('/') or '\0' in value or Path(value) == Path('/'):
            raise ValueError('虚拟机路径非法')
    if require_images and (not Path(vm['diskFile']).is_file() or Path(vm['diskFile']).is_symlink()):
        raise ValueError('系统磁盘不存在或不是独立文件')
    if require_images and vm.get('isoFile') and not Path(vm['isoFile']).is_file():
        raise ValueError('安装 ISO 不存在')
    if not 4096 <= int(vm.get('memMb', 0)) <= 32768:
        raise ValueError('Windows 11 至少需要 4096 MB 内存')

def ensure_metadata(vm, token, create=False):
    root = Path(vm['metaDir'])
    if root.is_symlink():
        raise ValueError('固件目录不能是符号链接')
    marker = root / '.agentos-standard.json'
    proof = {'id': vm['id'], 'owner': hashlib.sha256(token.encode()).hexdigest()}
    if root.exists():
        if not marker.is_file() or json.loads(marker.read_text()) != proof:
            raise ValueError('固件/TPM目录归属不匹配，拒绝接管')
    else:
        if not create:
            raise ValueError('标准固件目录尚未初始化')
        root.mkdir(mode=0o700, parents=True)
        write_json(marker, proof)
    return root

def probe():
    missing = [name for name in ['qemu-system-x86_64', 'swtpm'] if not shutil.which(name)]
    for name in ['OVMF_CODE_4M.secboot.fd', 'OVMF_VARS_4M.ms.fd']:
        if not (FIRMWARE / name).is_file():
            missing.append(name)
    gui = bool(os.environ.get('DISPLAY') or os.environ.get('WAYLAND_DISPLAY'))
    tpm = False
    qxl = False
    if not missing:
        result = subprocess.run(['qemu-system-x86_64', '-tpmdev', 'help'], capture_output=True, text=True)
        tpm = 'emulator' in result.stdout + result.stderr
        qxl = subprocess.run(['qemu-system-x86_64','-device','qxl-vga,help'],capture_output=True,text=True).returncode == 0
    return {'available': not missing and tpm, 'missing': missing, 'tpm2': tpm,
            'qxl': qxl,
            'secureBoot': not missing, 'gui': gui, 'kvm': os.access('/dev/kvm', os.R_OK | os.W_OK),
            'reason': '缺少标准主机组件' if missing or not tpm else None}

def prepare(vm, token):
    validate_vm(vm)
    available = probe()
    if not available['available']:
        raise ValueError('标准主机尚未就绪：' + str(available['missing']))
    if vm.get('graphics') == 'qxl' and not available.get('qxl'):
        raise ValueError('QXL 显示模块尚未就绪，请重新准备 Windows 11 标准环境')
    root = ensure_metadata(vm, token, create=True)
    variables = root / 'OVMF_VARS.fd'
    if not variables.exists():
        with variables.open('xb') as target, (FIRMWARE / 'OVMF_VARS_4M.ms.fd').open('rb') as source:
            shutil.copyfileobj(source, target)
    (root / 'tpm').mkdir(mode=0o700, exist_ok=True)
    return root

def read_state(root):
    file = root / 'state.json'
    return json.loads(file.read_text()) if file.is_file() else {}

def owned_running(vm, state):
    record = state.get('qemu')
    if not record or process_start(record.get('pid')) is None:
        return False
    if process_matches(record, f"AgentOS-Windows11-{vm['id']}"):
        return True
    if record and process_start(record.get('pid')) == record.get('start'):
        try:
            # Linux clears cmdline during exit, briefly before state becomes Z.
            if not Path(f"/proc/{int(record['pid'])}/cmdline").read_bytes():
                return False
        except FileNotFoundError:
            return False
        raise ValueError('进程身份不匹配，拒绝对其它进程操作')
    return False

def qmp(vm, execute, arguments=None):
    location = f"/run/agentos-host/{vm['id']}/qmp.sock"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        client.connect(location)
        stream = client.makefile('rwb', buffering=0)
        json.loads(stream.readline())
        for command in [{'execute': 'qmp_capabilities'}, {'execute': execute, **({'arguments': arguments} if arguments is not None else {})}]:
            stream.write((json.dumps(command) + '\n').encode())
            while True:
                reply = json.loads(stream.readline())
                if 'error' in reply:
                    raise ValueError(str(reply['error']))
                if 'return' in reply:
                    break
        return reply['return']

def stop_tpm(state):
    record = state.get('tpm')
    if process_matches(record, 'swtpm') or process_matches(record, '/usr/bin/swtpm'):
        os.kill(record['pid'], signal.SIGTERM)

def configure_console(vm, runtime):
    port = vm.get('consolePort')
    if type(port) is not int or not 5901 <= port <= 65535:
        raise ValueError('本机桌面端口无效')
    secret_file = runtime / 'console.secret'
    fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(secrets.token_urlsafe(6))
    args = ['-object', f'secret,id=agentos-vnc-password,file={str(secret_file).replace(",", ",,")}',
            '-vnc', f'127.0.0.1:{port-5900},password-secret=agentos-vnc-password']
    return args, {'port': port}

def console_connection(vm, runtime, state):
    if not owned_running(vm, state):
        raise ValueError('虚拟机尚未运行，请先启动这台电脑')
    console = state.get('console', {})
    if type(console.get('port')) is not int:
        raise ValueError('当前虚拟机使用旧显示配置；请保存文件后正常停止并重新启动，以启用 TigerVNC')
    endpoint = qmp(vm, 'query-vnc')
    if not endpoint.get('enabled') or endpoint.get('host') != '127.0.0.1' or endpoint.get('auth') != 'vnc' or endpoint.get('service') != str(console['port']):
        raise ValueError('本机桌面通道归属或认证状态不匹配')
    secret_file = runtime / 'console.secret'
    if secret_file.is_symlink():
        raise ValueError('本机桌面凭据文件无效')
    password = secret_file.read_text()
    if not re.fullmatch(r'[a-zA-Z0-9_-]{8}', password):
        raise ValueError('本机桌面凭据无效')
    if qmp(vm, 'query-status').get('status') == 'suspended':
        if not qmp(vm, 'query-current-machine').get('wakeup-suspend-support'):
            raise ValueError('客户机正在睡眠，但当前机器不支持唤醒')
        qmp(vm, 'system_wakeup')
        deadline = time.monotonic() + 10
        while qmp(vm, 'query-status').get('status') == 'suspended':
            if time.monotonic() >= deadline:
                raise ValueError('已请求唤醒，客户机仍未恢复')
            time.sleep(.2)
    return {'port': console['port'], 'password': password}

def activate_installation_boot(vm, root):
    # Only an unchanged, verified blank disk may receive initial DVD activation.
    # Any observed change permanently disarms keys; it is not proof of Setup.
    marker = root / 'automatic-boot.json'
    if vm.get('automaticInstall') is not True:
        return None
    if marker.exists():
        try:
            prior = json.loads(marker.read_text())
            if prior.get('state') != 'pending':
                return {'state': 'disabled'}
        except (OSError, ValueError):
            return {'state': 'disabled'}
    def still_blank():
        try:
            disk = Path(vm['diskFile'])
            return bool(re.fullmatch('[a-f0-9]{64}', vm.get('blankDiskSha256', ''))) and not disk.is_symlink() and disk.stat().st_size <= 64*1024*1024 and hashlib.sha256(disk.read_bytes()).hexdigest() == vm['blankDiskSha256']
        except (OSError, KeyError):
            return False
    def disabled():
        write_json(marker, {'id': vm['id'], 'state': 'disabled', 'reason': 'disk-changed-or-unavailable'})
        return {'state': 'disabled'}
    deadline = time.monotonic() + 20
    for attempt in range(20):
        if not still_blank():
            return disabled()
        if time.monotonic() >= deadline:
            break
        try:
            qmp(vm, 'send-key', {'keys': [{'type': 'qcode', 'data': 'ret'}], 'hold-time': 80})
        except (OSError, ValueError):
            pass  # Unknown key outcome; recheck the disk before any retry.
        time.sleep(1)
    if not still_blank():
        return disabled()
    write_json(marker, {'id': vm['id'], 'state': 'pending'})
    return {'state': 'pending'}

def ppm_to_png(ppm):
    header = re.match(rb'P6\s+(\d+)\s+(\d+)\s+255\r?\n', ppm[:128])
    if not header:
        raise ValueError('显示器没有返回有效的 PPM 图像')
    width, height = map(int, header.groups())
    if not 1 <= width <= 4096 or not 1 <= height <= 4096:
        raise ValueError('显示器图像尺寸超出限制')
    pixels = ppm[header.end():]
    if len(pixels) != width * height * 3:
        raise ValueError('显示器图像数据不完整')
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff)
    rows = b''.join(b'\0' + pixels[y*width*3:(y+1)*width*3] for y in range(height))
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows, 6)) + chunk(b'IEND', b'')
    if len(png) > 4 * 1024 * 1024:
        raise ValueError('PNG 图像超过 4 MiB 返回上限')
    return png, width, height

def capture_desktop(vm):
    runtime = RUNTIME_ROOT / vm['id']
    fd, filename = tempfile.mkstemp(prefix='capture-', suffix='.ppm', dir=runtime)
    os.close(fd)
    try:
        qmp(vm, 'screendump', {'filename': filename})
        with open(filename, 'rb') as image:
            ppm = image.read(50 * 1024 * 1024 + 1)
        if len(ppm) > 50 * 1024 * 1024:
            raise ValueError('显示器图像超过读取限制')
        png, width, height = ppm_to_png(ppm)
        return {'mimeType': 'image/png', 'data': base64.b64encode(png).decode('ascii'), 'width': width, 'height': height, 'bytes': len(png)}
    finally:
        Path(filename).unlink(missing_ok=True)

def desktop_input(vm, data):
    if not isinstance(data, dict) or set(data) - {'action', 'x', 'y', 'button', 'key', 'delta'}:
        raise ValueError('桌面输入参数无效')
    action = data.get('action')
    if action in ['move', 'click']:
        x,y=data.get('x'),data.get('y')
        if type(x) is not int or type(y) is not int or x<0 or y<0:
            raise ValueError('鼠标坐标无效')
        button=data.get('button','left')
        if button not in ['left','middle','right']:
            raise ValueError('鼠标按钮无效')
        screen=capture_desktop(vm)
        if x>=screen['width'] or y>=screen['height']:
            raise ValueError('鼠标坐标超出当前屏幕，请重新截图')
        qmp(vm,'input-send-event',{'events':[
            {'type':'abs','data':{'axis':'x','value':round(x*32767/max(1,screen['width']-1))}},
            {'type':'abs','data':{'axis':'y','value':round(y*32767/max(1,screen['height']-1))}}]})
        if action=='click':
            for down in [True,False]:qmp(vm,'input-send-event',{'events':[{'type':'btn','data':{'button':button,'down':down}}]})
    elif action=='key':
        keys=str(data.get('key','')).split('+')
        allowed=set('abcdefghijklmnopqrstuvwxyz0123456789') | {'ret','tab','esc','spc','backspace','delete','insert','home','end','pgup','pgdn','up','down','left','right','ctrl','alt','shift','meta_l','caps_lock','minus','equal','comma','dot','slash','backslash','semicolon','apostrophe','bracket_left','bracket_right','grave_accent'} | {f'f{i}' for i in range(1,13)}
        if not 1<=len(keys)<=4 or any(key not in allowed for key in keys):
            raise ValueError('按键名称不受支持')
        qmp(vm,'send-key',{'keys':[{'type':'qcode','data':key} for key in keys],'hold-time':80})
    elif action=='scroll':
        delta=data.get('delta')
        if type(delta) is not int or not 1<=abs(delta)<=20:raise ValueError('滚动次数无效')
        for step in range(abs(delta)):
            for down in [True,False]:qmp(vm,'input-send-event',{'events':[{'type':'btn','data':{'button':'wheel-up' if delta>0 else 'wheel-down','down':down}}]})
    else:raise ValueError('不支持此桌面输入操作')
    return {'action':action,'sent':True}

def start(vm, token):
    root = prepare(vm, token)
    state = read_state(root)
    if owned_running(vm, state):
        activation = activate_installation_boot(vm, root)
        return {'status': 'running', 'pid': state['qemu']['pid'], 'accel': state['accel'], 'sshPort': vm['sshPort'], 'display': 'tigervnc' if state.get('console') else 'gtk', 'bootActivation': activation}
    stop_tpm(state)
    runtime = Path('/run/agentos-host') / vm['id']
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    display_mode = vm.get('displayMode', 'tigervnc')
    if display_mode not in ['tigervnc', 'gtk']:
        raise ValueError('显示模式无效')
    console_args, console = configure_console(vm, runtime) if display_mode == 'tigervnc' else ([], None)
    for name in ['swtpm.sock', 'qmp.sock']:
        file = runtime / name
        if file.exists():
            file.unlink()
    tpm_args = ['swtpm', 'socket', '--tpm2', '--tpmstate', f'dir={root / "tpm"}', '--ctrl', f'type=unixio,path={runtime / "swtpm.sock"}', '--flags', 'not-need-init']
    with (root / 'swtpm.log').open('ab') as log:
        tpm = subprocess.Popen(tpm_args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    state = {'tpm': {'pid': tpm.pid, 'start': process_start(tpm.pid)}}
    if console:
        state['console'] = console
    write_json(root / 'state.json', state)
    deadline = time.monotonic() + 8
    while not (runtime / 'swtpm.sock').exists():
        if tpm.poll() is not None or time.monotonic() > deadline:
            raise ValueError('TPM2 服务未能启动：' + (root / 'swtpm.log').read_text(errors='replace')[-600:])
        time.sleep(0.1)
    modes = [('kvm', vm['kvmArgv']), ('tcg', vm['argv'])] if probe()['kvm'] else [('tcg', vm['argv'])]
    for accel, argv in modes:
        if not argv or argv[0] != 'qemu-system-x86_64' or any(arg in argv for arg in ['-virtfs', '-fsdev', '-add-fd']):
            raise ValueError('虚拟机启动参数非法')
        environment = dict(os.environ, GDK_BACKEND='x11')
        with (root / 'qemu.log').open('ab') as log:
            child = subprocess.Popen(argv + console_args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=environment, cwd=root, start_new_session=True)
        state['qemu'] = {'pid': child.pid, 'start': process_start(child.pid)}
        state['accel'] = accel
        write_json(root / 'state.json', state)
        time.sleep(3)
        if child.poll() is None:
            # Confirm the monitor has actually started, rather than only trusting a PID.
            qmp(vm, 'query-status')
            activation = activate_installation_boot(vm, root)
            return {'status': 'running', 'pid': child.pid, 'accel': accel, 'sshPort': vm['sshPort'], 'tpm2': True, 'secureBoot': True, 'display': display_mode, 'bootActivation': activation}
    stop_tpm(state)
    raise ValueError('QEMU 启动失败：' + (root / 'qemu.log').read_text(errors='replace')[-1000:])

def stop(vm, token):
    root = ensure_metadata(vm, token)
    state = read_state(root)
    if not owned_running(vm, state):
        stop_tpm(state)
        return {'status': 'stopped'}
    qmp(vm, 'system_powerdown')
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if not owned_running(vm, state):
            stop_tpm(state)
            return {'status': 'stopped'}
        time.sleep(0.5)
    raise ValueError('客户机未完成关机，未强制断电；请在虚拟机窗口内关闭系统')

def dispatch(action, data):
    token = data.get('ownerToken', '')
    if not re.fullmatch(r'[a-f0-9]{64}', token):
        raise ValueError('主机归属凭据无效')
    marker = HOST_ROOT / 'owner.json'
    if action == 'initialize':
        HOST_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
        if marker.exists() and json.loads(marker.read_text()).get('token') != token:
            raise ValueError('发行版已有其它所有者，拒绝接管')
        write_json(marker, {'token': token})
        return {'initialized': True}
    if not marker.is_file() or json.loads(marker.read_text()).get('token') != token:
        raise ValueError('专属主机归属验证失败')
    if action == 'probe':
        return probe()
    vm = data.get('vm')
    validate_vm(vm, require_images=action in ['prepare', 'start'])
    # Network refreshes run concurrently; wait only for their lock, never retry an operation.
    lock = vm_lock(vm, wait_seconds=2) if action in ['network-status', 'capture-start', 'capture-stop', 'capture-list', 'capture-delete', 'capture-delete-many'] else vm_lock(vm)
    with lock:
        return dispatch_vm(action, vm, token, data.get('input'))

def dispatch_vm(action, vm, token, request_input=None):
    if action == 'prepare':
        prepare(vm, token)
        return {'prepared': True, 'tpm2': True, 'secureBoot': True}
    if action == 'start':
        return start(vm, token)
    if action == 'status' and not Path(vm['metaDir']).exists():
        return {'running': False}
    root = ensure_metadata(vm, token)
    state = read_state(root)
    if action == 'status':
        return {'running': owned_running(vm, state)}
    if action == 'network-status':
        return windows11_network.inspect(vm,state,qmp,owned_running)
    if action in ['capture-start','capture-stop','capture-list','capture-delete','capture-delete-many']:
        import network_capture
        if action=='capture-list':return {'id':vm['id'],'captures':network_capture.list_captures(vm,root,state)}
        if action=='capture-delete-many':
            if not isinstance(request_input,dict) or set(request_input)!={'captureIds','confirm'}:raise ValueError('抓包批量删除参数无效')
            return network_capture.delete_many(vm,root,state,request_input['captureIds'],request_input['confirm'])
        if action=='capture-delete':
            if not isinstance(request_input,dict) or set(request_input)!={'captureId','confirm'}:raise ValueError('抓包删除参数无效')
            return network_capture.delete_capture(vm,root,state,request_input['captureId'],request_input['confirm'])
        if action=='capture-stop':
            if not isinstance(request_input,dict) or set(request_input)!={'captureId'}:raise ValueError('抓包停止参数无效')
            return network_capture.stop(vm,root,state,request_input['captureId'])
        network=windows11_network.inspect(vm,state,qmp,owned_running)
        if not network.get('verified'):raise ValueError('无法核验目标网卡，未启动抓包')
        return network_capture.start(vm,root,state,network,request_input or {})
    if action == 'stop':
        return stop(vm, token)
    if action == 'inspect':
        if not owned_running(vm, state):
            raise ValueError('虚拟机尚未运行')
        return {'status': qmp(vm, 'query-status'), 'tpm': qmp(vm, 'query-tpm'), 'mice': qmp(vm, 'query-mice'), 'block': qmp(vm, 'query-block')}
    if action == 'console':
        return console_connection(vm, RUNTIME_ROOT / vm['id'], state)
    if action == 'activate-installation':
        if not owned_running(vm, state):
            raise ValueError('虚拟机当前未运行')
        return activate_installation_boot(vm, root)
    if action in ['desktop-screenshot','desktop-input']:
        if not owned_running(vm,state):raise ValueError('虚拟机尚未运行')
        if qmp(vm,'query-status').get('status')!='running':raise ValueError('客户机尚未运行或正在睡眠，请先打开桌面恢复')
        return capture_desktop(vm) if action=='desktop-screenshot' else desktop_input(vm,request_input)
    if action == 'eject-installation-media':
        if owned_running(vm, state):
            for device in ['displaydrivers', 'installiso']:
                media = [row for row in qmp(vm, 'query-block') if row.get('device') == device]
                if media and media[0].get('inserted'):
                    # Never force a locked optical drive out from under Windows Setup.
                    qmp(vm, 'eject', {'device': device, 'force': False})
                    if any(row.get('device') == device and row.get('inserted') for row in qmp(vm, 'query-block')):
                        raise ValueError('安装盘或驱动盘仍被客户机占用，请先退出安装程序后重试')
        return {'installationMediaAttached': False, 'next': '安装盘已弹出；下次启动从系统盘继续。原 ISO 文件保留。'}
    if action == 'cleanup':
        if owned_running(vm, state):
            raise ValueError('请先正常关闭虚拟机，再删除其 TPM 与固件状态')
        stop_tpm(state)
        for name in ['OVMF_VARS.fd', 'qemu.log', 'swtpm.log', 'serial.log', 'state.json', 'automatic-boot.json']:
            (root / name).unlink(missing_ok=True)
        for name in ['tpm2-00.permall', 'tpm2-00.volatilestate', 'tpm2-00.savestate', '.lock']:
            (root / 'tpm' / name).unlink(missing_ok=True)
        try:
            (root / 'tpm').rmdir()
        except OSError:
            pass  # User-added or unexpected files are retained.
        if set(p.name for p in root.iterdir()) == {'.agentos-standard.json'}:
            (root / '.agentos-standard.json').unlink()
            root.rmdir()
        return {'cleaned': True}
    raise ValueError('未知标准主机操作')

if __name__ == '__main__':
    try:
        request = json.loads(sys.stdin.read(128 * 1024))
        print(json.dumps({'ok': True, 'result': dispatch(sys.argv[1], request)}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'ok': False, 'code': 'WINDOWS11_HOST_FAILURE', 'error': str(error)}, ensure_ascii=False))
        sys.exit(1)
