// Passive per-VM captures. No caller-supplied interface, QMP endpoint or capture path.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fail} from './util.js';
import {createWindows11Runtime} from './windows11.js';
import {validateInstallParent} from './storage.js';
import {transferHostPath} from './guest-transfer.js';

const CAPTURE_ID=/^[a-f0-9]{32}$/;
const MAX_BYTES=128*1024*1024;
const FINAL=new Set(['completed','error','interrupted']);
function exact(input,keys) {
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!keys.includes(key)))throw fail('INVALID_PARAMS','网络分析请求参数无效');
}
function captureId(input) {
  if(typeof input.captureId!=='string'||!CAPTURE_ID.test(input.captureId))throw fail('INVALID_PARAMS','抓包标识无效');
  return input.captureId;
}

export function createNetworkAnalysis({registry,runtime=createWindows11Runtime({registry}),transferRoot=process.env.AGENTOS_TRANSFER_ROOT}={}) {
  function environment(input,keys) {
    exact(input,keys);const env=registry.get(input.id);
    if(env.managedOwner||env.backend!=='qemu'||env.kind!=='guided'||env.runtime!=='wsl-standard')throw fail('NETWORK_UNSUPPORTED','当前仅支持独立 Windows 标准虚拟机的网络核验与抓包；其他后端尚未验收');
    return env;
  }
  async function ownedCapture(input,keys) {
    const env=environment(input,keys),id=captureId(input),result=await runtime.captureList(env);
    const row=result.captures.find(item=>item.captureId===id);
    if(!row)throw fail('CAPTURE_NOT_FOUND','这台虚拟机没有该抓包记录');
    if(!FINAL.has(row.status))throw fail('CAPTURE_NOT_FINISHED','请等待抓包结束后导出');
    if(row.file!==`${id}/capture.pcap`||!Number.isInteger(row.bytes)||row.bytes<24||row.bytes>MAX_BYTES||!/^[a-f0-9]{64}$/.test(row.sha256||''))throw fail('CAPTURE_INVALID','抓包文件清单不完整或无效');
    const file=path.join(runtime.meta(env),'captures',id,'capture.pcap');
    validateInstallParent(file);
    const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
    try{
      const stat=fs.fstatSync(fd);
      if(!stat.isFile()||stat.nlink!==1||stat.size!==row.bytes)throw fail('CAPTURE_INVALID','抓包文件大小或类型发生变化');
      const hash=crypto.createHash('sha256'),buffer=Buffer.alloc(1024*1024);let offset=0;
      while(offset<stat.size){const count=fs.readSync(fd,buffer,0,Math.min(buffer.length,stat.size-offset),offset);if(!count)throw fail('CAPTURE_INVALID','抓包文件不完整');hash.update(buffer.subarray(0,count));offset+=count;}
      if(hash.digest('hex')!==row.sha256)throw fail('CAPTURE_INVALID','抓包文件校验失败');
      return {env,row,file,fd};
    }catch(error){fs.closeSync(fd);throw error;}
  }
  return {
    async status(input){return runtime.networkStatus(environment(input,['id']));},
    async set(input){
      const env=environment(input,['id','mode','confirm']);
      if(input.confirm!==true)throw fail('APPROVAL_REQUIRED','请确认修改此虚拟机的网络模式');
      if(!['isolated','internet'].includes(input.mode))throw fail('INVALID_PARAMS','请选择隔离或 NAT 联网');
      if(await runtime.isRunning(env))throw fail('ENV_RUNNING','请先正常停止这台电脑，再修改网络并启动');
      await registry.update(env.id,{networkMode:input.mode});
      return {id:env.id,configuredMode:input.mode,effective:false,next:'网络模式已保存，启动后重新核验实际状态'};
    },
    async start(input){
      const env=environment(input,['id','durationSeconds','maxBytes']);
      const durationSeconds=input.durationSeconds??60,maxBytes=input.maxBytes??16*1024*1024;
      if(!Number.isInteger(durationSeconds)||durationSeconds<5||durationSeconds>900||!Number.isInteger(maxBytes)||maxBytes<65536||maxBytes>MAX_BYTES)throw fail('INVALID_PARAMS','抓包时长须为5–900秒，大小须为64 KiB–128 MiB');
      return runtime.captureStart(env,{durationSeconds,maxBytes});
    },
    async stop(input){const env=environment(input,['id','captureId']);return runtime.captureStop(env,captureId(input));},
    async list(input){return runtime.captureList(environment(input,['id']));},
    async delete(input){
      const env=environment(input,['id','captureId','confirm']);
      if(input.confirm!==true)throw fail('APPROVAL_REQUIRED','请确认永久删除这条抓包的原始 PCAP 和记录；已导出的副本保留');
      return runtime.captureDelete(env,captureId(input),true);
    },
    async deleteMany(input){
      const env=environment(input,['id','captureIds','confirm']);
      if(input.confirm!==true)throw fail('APPROVAL_REQUIRED','请确认永久删除所选抓包的原始 PCAP 和记录；已导出的副本保留');
      const ids=input.captureIds;
      if(!Array.isArray(ids)||ids.length<1||ids.length>100||ids.some(id=>typeof id!=='string'||!CAPTURE_ID.test(id))||new Set(ids).size!==ids.length)throw fail('INVALID_PARAMS','请提供 1–100 个互不重复的有效抓包 ID');
      return runtime.captureDeleteMany(env,[...ids],true);
    },
    async artifact(input){const capture=await ownedCapture(input,['id','captureId']);fs.closeSync(capture.fd);return {file:capture.file,manifest:capture.row};},
    async export(input){
      exact(input,['id','captureId','hostPath']);
      const target=transferHostPath(input.hostPath,transferRoot,{download:true});
      if(path.extname(target).toLowerCase()!=='.pcap'||/[<>:"|?*\x00-\x1f]/.test(path.relative(transferRoot,target)))throw fail('TRANSFER_PATH_DENIED','请选择交换目录中的 .pcap 文件名');
      const {row,fd}=await ownedCapture(input,['id','captureId','hostPath']);let output=null,created=false;
      try{
        output=fs.openSync(target,'wx',0o600);created=true;
        const buffer=Buffer.alloc(1024*1024),hash=crypto.createHash('sha256');let offset=0;
        while(offset<row.bytes){const count=fs.readSync(fd,buffer,0,Math.min(buffer.length,row.bytes-offset),offset);if(!count)throw fail('CAPTURE_INVALID','导出时文件发生变化');hash.update(buffer.subarray(0,count));let written=0;while(written<count)written+=fs.writeSync(output,buffer,written,count-written);offset+=count;}
        if(hash.digest('hex')!==row.sha256)throw fail('CAPTURE_INVALID','导出时文件发生变化');
        fs.fsyncSync(output);fs.closeSync(output);output=null;
        return {id:input.id,captureId:row.captureId,hostPath:target,bytes:row.bytes,sha256:row.sha256,format:'pcap',linkType:'Ethernet'};
      }catch(error){if(output!==null)fs.closeSync(output);if(created)fs.unlinkSync(target);throw error;}
      finally{fs.closeSync(fd);}
    }
  };
}
