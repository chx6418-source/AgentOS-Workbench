"""Read-only verification of the single owned standard-QEMU network."""
from pathlib import Path
import re
import stat

MIRROR_ROW = re.compile(r'- agentos-cap-([a-f0-9]{32}): type=filter-mirror,vnet_hdr_support=false,outdev=agentos-char-\1,position=tail,status=on,insert=behind,netdev=([#A-Za-z0-9_.-]{1,128}),queue=all')

def unknown(reason):
    return {'verified':False,'mode':'unknown','isolationVerified':False,'reason':reason}

def parse_network(argv, monitor, ssh_port, trusted_mirrors=None):
    if not isinstance(argv,list) or argv.count('-nic')!=1 or any(x in argv for x in ['-netdev','-net','-readconfig']):
        return unknown('网卡不是唯一的标准 user 网络，未确认隔离')
    for i,arg in enumerate(argv[:-1]):
        if arg=='-device' and (re.match(r'(?:e1000|rtl8139|virtio-net|vmxnet|ne2k|pcnet)',argv[i+1]) or 'netdev=' in argv[i+1]):
            return unknown('发现额外网卡，未确认隔离')
    try:
        parts=argv[argv.index('-nic')+1].split(',')
        if parts[0]!='user':return unknown('当前不是 user 网络')
        options={}
        for part in parts[1:]:
            key,value=part.split('=',1)
            if key in options or key not in ['id','restrict','ipv6','model','hostfwd']:
                return unknown('发现非标准网络选项或额外转发')
            options[key]=value
        if options.get('restrict') not in ['on','off'] or options.get('model')!='e1000e':
            return unknown('网卡型号或隔离选项无法确认')
        if options.get('ipv6') not in [None,'on','off']:return unknown('IPv6 选项无效')
        if type(ssh_port) is not int or not 1<=ssh_port<=65535 or options.get('hostfwd')!=f'tcp:127.0.0.1:{ssh_port}-:22':
            return unknown('管理转发不匹配或不是本机环回地址')
        rows=[];mirrors=[];in_filters=False
        for line in monitor.splitlines():
            line=line.strip().lstrip('\\ ').strip()
            if line=='filters:' and not in_filters:
                in_filters=True
                continue
            if in_filters:
                mirror=MIRROR_ROW.fullmatch(line)
                if not mirror:return unknown('发现未核验的网络过滤器')
                mirrors.append(mirror.groups())
                continue
            match=re.fullmatch(r'([#A-Za-z0-9_.-]{1,128}): index=\d+,type=([a-z0-9_-]+)(?:,(.*))?',line)
            if not match:return unknown('运行时网络拓扑无法解析')
            rows.append(match.groups())
        if len(rows)!=2 or sorted(row[1]for row in rows)!=['nic','user']:
            return unknown('运行时网络拓扑不是单网卡 user 网络')
        nic=next(row for row in rows if row[1]=='nic')
        net=next(row for row in rows if row[1]=='user')
        if in_filters and (len(mirrors)!=1 or any(netdev!=net[0] or (trusted_mirrors or {}).get(identifier)!=net[0] for identifier,netdev in mirrors)):
            return unknown('网络镜像归属无法核验')
        if 'model=e1000e' not in (nic[2]or'').split(',') or 'restrict='+options['restrict'] not in (net[2]or'').split(','):
            return unknown('实际网卡与进程启动参数不一致')
        if options.get('id') and options['id']!=net[0]:return unknown('实际网络设备 ID 不一致')
        isolated=options['restrict']=='on';ipv6_off=options.get('ipv6')=='off'
        return {'verified':True,'mode':'isolated'if isolated else'internet','isolationVerified':isolated and ipv6_off,
                'netdevId':net[0],'nicId':nic[0],'ipv6Disabled':ipv6_off,
                'sshForward':{'address':'127.0.0.1','port':ssh_port,'guestPort':22},
                'reason':('隔离已核验；仅保留本机发起的 SSH 管理转发' if ipv6_off else '旧版网络参数；正常重启后应用明确的 IPv6 隔离策略') if isolated else 'NAT 联网；不适合直接运行未知恶意样本'}
    except (ValueError,IndexError,TypeError):
        return unknown('网络启动参数无法核验')

def verify_forwards(table,netdev,ssh_port):
    # HMP can add forward rules after launch. argv alone cannot prove the current boundary.
    if not isinstance(table,str):return False
    lines=[line.strip()for line in table.splitlines()if line.strip()]
    if len(lines)<3 or lines[0]!=f'Hub -1 ({netdev}):' or not lines[1].startswith('Protocol[State]'):return False
    forwards=[]
    for line in lines[2:]:
        match=re.fullmatch(r'((?:TCP|UDP|ICMP)\[(?:[A-Z0-9_]+|-?\d+ sec)\])\s+(.*)',line)
        if not match:return False
        columns=[match[1],*match[2].split()]
        if len(columns)!=8:return False
        if 'HOST_FORWARD'in columns[0]:forwards.append(columns)
    return len(forwards)==1 and forwards[0][0]=='TCP[HOST_FORWARD]' and forwards[0][2:6]==['127.0.0.1',str(ssh_port),'10.0.2.15','22']

def owned_mirrors(vm,state,qmp,monitor):
    """Read-only proof for the collector's one passive mirror; never reconcile captures."""
    rows=[MIRROR_ROW.fullmatch(line.strip()) for line in monitor.splitlines() if line.strip().startswith('- ')]
    if len(rows)!=1 or rows[0] is None:return {}
    identifier,netdev=rows[0].groups()
    try:
        import network_capture as capture
        root=capture.safe_path(vm['metaDir'])
        directory,owner=capture._directory(vm,root,identifier)
        if owner.get('qemu')!=state.get('qemu') or not capture.owned_qemu(vm,owner['qemu']):return {}
        if owner.get('network',{}).get('netdevId')!=netdev:return {}
        if capture._manifest(directory,owner).get('status') not in capture.ACTIVE or not capture._worker_alive(directory,owner):return {}
        worker=capture._read_json(directory/'worker.json')
        expected=[str(Path(capture.__file__).absolute()).encode(),b'--worker',str(root).encode(),identifier.encode()]
        command=capture.process_command(worker['pid'])
        # /proc cmdline ends in one NUL; preserve any additional empty argv entries.
        if command and command[-1]==b'':command=command[:-1]
        if command[1:]!=expected:return {}
        runtime=capture._runtime(vm,root,identifier)
        location=capture.safe_path(runtime/'mirror.sock')
        journal=capture._read_json(directory/'runtime.json')
        actual=runtime.lstat();sock=location.lstat()
        if not stat.S_ISDIR(actual.st_mode) or not stat.S_ISSOCK(sock.st_mode):return {}
        if (actual.st_dev,actual.st_ino)!=(journal.get('device'),journal.get('inode')):return {}
        if (sock.st_dev,sock.st_ino)!=(journal.get('socket',{}).get('device'),journal.get('socket',{}).get('inode')):return {}
        chars=[item for item in qmp(vm,'query-chardev') if item.get('label')=='agentos-char-'+identifier]
        # QEMU 8.2 reports a client UNIX socket simply as "unix:" and frontend-open=false.
        if len(chars)!=1 or chars[0].get('filename') not in ['unix:','unix:'+str(location)]:return {}
        if not capture._worker_alive(directory,owner) or not capture.owned_qemu(vm,owner['qemu']):return {}
        return {identifier:netdev}
    except (OSError,ValueError,KeyError,TypeError,AttributeError,IndexError):
        return {}

def inspect(vm,state,qmp,owned_running):
    configured=vm.get('networkMode','isolated')
    if not owned_running(vm,state):
        return {'id':vm['id'],'running':False,'configuredMode':configured,'mode':'stopped','verified':False,'isolationVerified':False,'reason':'虚拟机已停止；启动后核验实际网络'}
    argv=Path(f"/proc/{state['qemu']['pid']}/cmdline").read_bytes().decode('utf-8').rstrip('\0').split('\0')
    monitor=qmp(vm,'human-monitor-command',{'command-line':'info network'})
    result=parse_network(argv,monitor,vm.get('sshPort'),owned_mirrors(vm,state,qmp,monitor))
    if result.get('verified') and not verify_forwards(qmp(vm,'human-monitor-command',{'command-line':'info usernet'}),result['netdevId'],vm.get('sshPort')):
        result=unknown('运行时转发表不匹配；可能存在额外转发，未确认隔离')
    # Recheck identity after querying a potentially exiting process.
    if not owned_running(vm,state):result=unknown('读取期间虚拟机进程已改变')
    return {'id':vm['id'],'running':True,'configuredMode':configured,**result,'configurationMatches':result.get('mode')==configured}
