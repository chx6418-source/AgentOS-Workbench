import importlib.util
import contextlib
import json
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent / 'server'))
import network_capture

location=Path(__file__).parent.parent/'server/windows11_network.py'
class NetworkTests(unittest.TestCase):
    def load(self):
        self.assertTrue(location.is_file(),'Actual network inspection has not been implemented')
        spec=importlib.util.spec_from_file_location('network',location)
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
    def args(self,restrict='on',extra=''):
        return ['qemu-system-x86_64','-name','AgentOS-Windows11-test-owned','-nic',f'user,id=agentos-net0,restrict={restrict},ipv6=off,model=e1000e,hostfwd=tcp:127.0.0.1:22222-:22'+extra]
    def info(self,mode='on',name='agentos-net0'):
        return f'e1000e.0: index=0,type=nic,model=e1000e,macaddr=52:54:00:12:34:56\r\n \\ {name}: index=0,type=user,net=10.0.2.0,restrict={mode}\r\n'
    def test_verified_isolation_uses_process_and_monitor_not_configuration(self):
        n=self.load();r=n.parse_network(self.args(),self.info(),22222)
        self.assertEqual(r['mode'],'isolated');self.assertTrue(r['isolationVerified']);self.assertEqual(r['netdevId'],'agentos-net0')
        r=n.parse_network(self.args('off'),self.info('off'),22222)
        self.assertEqual(r['mode'],'internet');self.assertFalse(r['isolationVerified'])
    def test_legacy_nic_can_be_captured_but_missing_explicit_ipv6_policy_is_visible(self):
        n=self.load();args=self.args();args[-1]=args[-1].replace('id=agentos-net0,','').replace('ipv6=off,','')
        r=n.parse_network(args,self.info(name='#net062'),22222)
        self.assertTrue(r['verified']);self.assertFalse(r['isolationVerified']);self.assertEqual(r['netdevId'],'#net062')
    def test_extra_nics_uncontrolled_forwarding_and_monitor_mismatch_are_unknown(self):
        n=self.load()
        bad=[self.args()+['-nic','user'],self.args()+['-netdev','tap,id=other'],self.args(extra=',guestfwd=tcp:10.0.2.5:80-cmd:evil'),self.args(extra=',smb=/tmp'),self.args(extra=',hostfwd=tcp::80-:80'),self.args()+['-device','e1000e,netdev=other'],self.args()+['-readconfig','extra.conf']]
        for args in bad:self.assertFalse(n.parse_network(args,self.info(),22222)['verified'])
        self.assertFalse(n.parse_network(self.args(),self.info('off'),22222)['verified'])
        self.assertFalse(n.parse_network(self.args(),self.info()+'other: index=0,type=user\n',22222)['verified'])
        self.assertFalse(n.parse_network(self.args(),self.info(),33333)['verified'])
    def test_runtime_forwarding_requires_exact_loopback_ssh_rule(self):
        n=self.load();table='Hub -1 (agentos-net0):\n  Protocol[State] FD Source Address Port Dest. Address Port RecvQ SendQ\n  TCP[HOST_FORWARD] 14 127.0.0.1 22222 10.0.2.15 22 0 0\n  TCP[ESTABLISHED] 15 10.0.2.2 60000 10.0.2.15 22 0 0\n'
        self.assertTrue(n.verify_forwards(table,'agentos-net0',22222))
        self.assertTrue(n.verify_forwards(table+' UDP[120 sec] 16 10.0.2.15 40000 10.0.2.3 53 0 0\n ICMP[60 sec] 17 10.0.2.15 - 10.0.2.2 - 0 0\n','agentos-net0',22222))
        for value in [table.replace('127.0.0.1','0.0.0.0'),table.replace('22222','22223'),table+' TCP[HOST_FORWARD] 18 127.0.0.1 4444 10.0.2.15 80 0 0\n',table.replace('TCP[HOST_FORWARD]','UDP[HOST_FORWARD]'),table.replace('agentos-net0','other'),'',table.replace('  TCP[HOST_FORWARD] 14 127.0.0.1 22222 10.0.2.15 22 0 0\n','')]:
            self.assertFalse(n.verify_forwards(value,'agentos-net0',22222))

    @contextlib.contextmanager
    def owned_mirror(self):
        n=self.load();capture_id='2fd95587a0aa0a6280b7dc28c7539b9a'
        with tempfile.TemporaryDirectory() as folder, contextlib.ExitStack() as stack:
            root=Path(folder)/'metadata';root.mkdir()
            stack.enter_context(patch.object(network_capture,'RUNTIME_ROOT',Path(folder)/'runtime'))
            vm={'id':'test-owned','metaDir':str(root),'sshPort':22222,'networkMode':'isolated'}
            state={'qemu':{'pid':123456,'start':'qemu-start'}}
            directory=root/'captures'/capture_id;directory.mkdir(parents=True)
            owner={'version':1,'captureId':capture_id,'vmId':vm['id'],'qemu':state['qemu'],
                   'network':{'netdevId':'agentos-net0','mode':'isolated'}}
            manifest={'captureId':capture_id,'file':capture_id+'/capture.pcap','status':'running'}
            worker={'captureId':capture_id,'pid':123457,'start':'worker-start'}
            for name,value in [('owner.json',owner),('manifest.json',manifest),('worker.json',worker)]:
                network_capture._exclusive(directory/name,value)
            runtime=network_capture._runtime(vm,root,capture_id);runtime.mkdir(parents=True)
            listener=stack.enter_context(socket.socket(socket.AF_UNIX,socket.SOCK_STREAM))
            listener.bind(str(runtime/'mirror.sock'))
            directory_info=runtime.stat();socket_info=(runtime/'mirror.sock').stat()
            journal={'device':directory_info.st_dev,'inode':directory_info.st_ino,
                     'socket':{'device':socket_info.st_dev,'inode':socket_info.st_ino}}
            network_capture._exclusive(directory/'runtime.json',journal)
            # QEMU 8.2 client sockets expose neither their path nor frontend-open=true.
            chars=[{'label':'agentos-char-'+capture_id,'filename':'unix:','frontend-open':False}]
            monitor=[self.info()+f'filters:\r\n  - agentos-cap-{capture_id}: type=filter-mirror,vnet_hdr_support=false,outdev=agentos-char-{capture_id},position=tail,status=on,insert=behind,netdev=agentos-net0,queue=all\r\n']
            table='Hub -1 (agentos-net0):\n Protocol[State] FD Source Address Port Dest. Address Port RecvQ SendQ\n TCP[HOST_FORWARD] 14 127.0.0.1 22222 10.0.2.15 22 0 0\n'
            def qmp(vm,command,args=None):
                if command=='query-chardev':return chars
                if command=='human-monitor-command':return monitor[0] if args['command-line']=='info network' else table
                self.fail('unexpected QMP command: '+command)
            original_read=Path.read_bytes
            stack.enter_context(patch.object(Path,'read_bytes',lambda path: '\0'.join(self.args()).encode()+b'\0' if str(path)=='/proc/123456/cmdline' else original_read(path)))
            stack.enter_context(patch.object(network_capture,'process_start',side_effect=lambda pid: {123456:'qemu-start',123457:'worker-start'}.get(pid)))
            stack.enter_context(patch.object(network_capture,'process_command',side_effect=lambda pid:
                [b'qemu-system-x86_64',b'-name',b'AgentOS-Windows11-test-owned',b''] if pid==123456 else
                [b'python3',str(Path(network_capture.__file__).absolute()).encode(),b'--worker',str(root).encode(),capture_id.encode(),b''] if pid==123457 else []))
            yield n,vm,state,qmp,directory,chars,monitor

    def test_owned_live_passive_mirror_preserves_verified_network(self):
        with self.owned_mirror() as (n,vm,state,qmp,directory,chars,monitor):
            # Uncorroborated monitor text alone must remain unknown.
            self.assertFalse(n.parse_network(self.args(),monitor[0],22222)['verified'])
            result=n.inspect(vm,state,qmp,lambda *_:True)
            self.assertTrue(result['verified'],result)
            self.assertTrue(result['isolationVerified'])
            self.assertEqual(result['netdevId'],'agentos-net0')
            legacy=self.args('off');legacy[-1]=legacy[-1].replace('id=agentos-net0,','').replace('ipv6=off,','')
            monitor[0]=monitor[0].replace('agentos-net0','#net062').replace('restrict=on','restrict=off')
            owner=json.loads((directory/'owner.json').read_text());owner['network']={'netdevId':'#net062','mode':'internet'}
            (directory/'owner.json').write_text(json.dumps(owner));vm['networkMode']='internet'
            original_qmp=qmp
            def legacy_qmp(vm,command,args=None):
                result=original_qmp(vm,command,args)
                return result.replace('agentos-net0','#net062') if isinstance(result,str) else result
            with patch.object(self,'args',return_value=legacy):
                result=n.inspect(vm,state,legacy_qmp,lambda *_:True)
            self.assertTrue(result['verified'],result);self.assertEqual(result['mode'],'internet')
            self.assertFalse(result['isolationVerified']);self.assertEqual(result['netdevId'],'#net062')

    def test_foreign_redirect_injection_or_changed_filter_options_remain_unknown(self):
        with self.owned_mirror() as (n,vm,state,qmp,directory,chars,monitor):
            original=monitor[0]
            for changed in [original.replace('filter-mirror','filter-redirector'),original.replace('queue=all','queue=tx'),
                            original.replace('vnet_hdr_support=false','vnet_hdr_support=true'),
                            original.replace('netdev=agentos-net0,queue','netdev=foreign,queue'),
                            original.replace('queue=all','queue=all,indev=foreign'),original+original.split('filters:\r\n')[1],
                            original.replace('agentos-cap-2fd95587a0aa0a6280b7dc28c7539b9a','foreign-filter'),
                            original+'other: index=1,type=user\r\n']:
                with self.subTest(monitor=changed):
                    monitor[0]=changed
                    self.assertFalse(n.inspect(vm,state,qmp,lambda *_:True)['verified'])

    def test_missing_stale_or_mismatched_capture_proof_remains_unknown(self):
        for damage in ['owner-vm','owner-qemu','owner-netdev','worker-dead','worker-extra-empty','worker-extra-arg','manifest-finished','runtime-inode','socket-path','socket-tcp','metadata-symlink']:
            with self.subTest(damage=damage),self.owned_mirror() as (n,vm,state,qmp,directory,chars,monitor):
                if damage.startswith('owner-'):
                    owner=json.loads((directory/'owner.json').read_text())
                    if damage=='owner-vm':owner['vmId']='foreign'
                    if damage=='owner-qemu':owner['qemu']['start']='old-process'
                    if damage=='owner-netdev':owner['network']['netdevId']='foreign'
                    (directory/'owner.json').write_text(json.dumps(owner))
                elif damage=='worker-dead':(directory/'worker.json').unlink()
                elif damage in ['worker-extra-empty','worker-extra-arg']:
                    command=network_capture.process_command(123457)
                    command.insert(-1,b'' if damage=='worker-extra-empty' else b'extra')
                    original_command=network_capture.process_command
                    with patch.object(network_capture,'process_command',side_effect=lambda pid:command if pid==123457 else original_command(pid)):
                        self.assertFalse(n.inspect(vm,state,qmp,lambda *_:True)['verified'])
                    continue
                elif damage=='manifest-finished':
                    manifest=json.loads((directory/'manifest.json').read_text());manifest['status']='completed'
                    (directory/'manifest.json').write_text(json.dumps(manifest))
                elif damage=='runtime-inode':
                    journal=json.loads((directory/'runtime.json').read_text());journal['socket']['inode']+=1
                    (directory/'runtime.json').write_text(json.dumps(journal))
                elif damage=='socket-path':chars[0]['filename']='unix:/tmp/foreign.sock'
                elif damage=='socket-tcp':chars[0]['filename']='tcp:127.0.0.1:4444'
                elif damage=='metadata-symlink':
                    (directory/'owner.json').rename(directory/'saved-owner.json')
                    (directory/'owner.json').symlink_to(directory/'saved-owner.json')
                self.assertFalse(n.inspect(vm,state,qmp,lambda *_:True)['verified'])

if __name__=='__main__':unittest.main()
