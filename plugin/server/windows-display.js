// Fixed, signed Windows Guest display configuration. No host/Guest command execution.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildSeedIso} from './backends/iso9660.js';
import {fail} from './util.js';

export const WINDOWS_DISPLAY_PROFILE='qxl-fullhd-v1';
const DRIVER_DIR=fileURLToPath(new URL('../vendor/qxl/',import.meta.url));
const HASHES={
  'qxldod.inf':'ce760456db38bc2f4169cd347ee9bd18129440da6d87274e7e3cae4814b07ab3',
  'qxldod.cat':'2d8411beb9c58ea117c34c59cecd2c0f8df0780b13120cbf6e07b966c415ba13',
  'qxldod.sys':'1b2f517044d5349c6e338c8a035274d1a423c129f376208a8702568812bcff8e'
};
const digest=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const component=(name,body)=>`<component name="${name}" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">${body}</component>`;
const display='<Display><ColorDepth>32</ColorDepth><HorizontalResolution>1920</HorizontalResolution><VerticalResolution>1080</VerticalResolution><RefreshRate>60</RefreshRate></Display>';
export function windowsDisplayAnswer(){
  return '<?xml version="1.0" encoding="utf-8"?>\r\n'+
    '<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">'+
    '<settings pass="windowsPE">'+component('Microsoft-Windows-Setup','<UseConfigurationSet>true</UseConfigurationSet><UserData><AcceptEula>false</AcceptEula><ProductKey><WillShowUI>Always</WillShowUI></ProductKey></UserData>')+
    component('Microsoft-Windows-PnpCustomizationsWinPE','<DriverPaths><PathAndCredentials wcm:keyValue="1" wcm:action="add"><Path>%configsetroot%</Path></PathAndCredentials></DriverPaths>')+'</settings>'+
    '<settings pass="specialize">'+component('Microsoft-Windows-Shell-Setup',display)+'</settings>'+
    '<settings pass="oobeSystem">'+component('Microsoft-Windows-Shell-Setup',display)+'</settings></unattend>\r\n';
}
export function buildWindowsDisplayMedia({driverDir=DRIVER_DIR}={}){
  const files=[{name:'AUTOUNATTEND.XML',content:windowsDisplayAnswer()},...readWindowsDisplayDrivers(driverDir)];
  const iso=buildSeedIso({volumeId:'AGENTOS_DISPLAY',longNames:true,files,now:()=>new Date(2000,0,1,0,0,0)});
  return {iso,sha256:digest(iso),profile:WINDOWS_DISPLAY_PROFILE};
}
export function readWindowsDisplayDrivers(driverDir=DRIVER_DIR){
  const files=[];
  try{
    if(fs.lstatSync(driverDir).isSymbolicLink())throw Error('linked bundle');
    for(const [name,hash] of Object.entries(HASHES)){
      const file=path.join(driverDir,name),stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink())throw Error('invalid bundle file');
      const content=fs.readFileSync(file);if(digest(content)!==hash)throw Error('driver hash mismatch');
      files.push({name:name.toUpperCase(),content});
    }
  }catch{throw fail('DISPLAY_DRIVER_INVALID','Windows 高清显示驱动缺失或校验失败，请恢复完整插件包后重试');}
  return files;
}
export function verifyWindowsDisplayMedia(file){
  const expected=buildWindowsDisplayMedia();
  try{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==expected.iso.length||digest(fs.readFileSync(file))!==expected.sha256)throw Error('media changed');
  }catch{throw fail('DISPLAY_MEDIA_INVALID','这台 Windows 的自动显示驱动盘缺失或损坏，未启动；请恢复安装文件后重试');}
  return expected.sha256;
}
