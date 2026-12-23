// Local Owner setup surfaces. Managed Core cannot configure remote hosts or SDK paths.
import fs from 'node:fs';
import path from 'node:path';
import { fail, readJsonFile, writeJsonAtomic } from './util.js';
import { createAndroidSetupService, detectAndroidBackend } from './backends/android.js';
import { createIosBackend, createIosConnectionService } from './backends/ios.js';

export function androidEnvironment(registry) {
  let settings;
  try { settings = readJsonFile(path.join(registry.home, 'mobile-settings.json')); }
  catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
  return { ...process.env, ...(settings?.androidSdkRoot ? { ANDROID_SDK_ROOT: settings.androidSdkRoot } : {}) };
}

export function createMobileServices({ registry, canManage = () => false } = {}) {
  const iosConnection = createIosConnectionService({ registry, canManage });
  const ios = createIosBackend({ registry, connectionService: iosConnection });
  let androidJob = { status: 'idle', steps: [], progress: 0 };
  let promise = Promise.resolve();
  return {
    iosConnection, ios, status: () => structuredClone(androidJob), wait: () => promise,
    async inspect() {
      const [android, remote] = await Promise.all([
        detectAndroidBackend({ env: androidEnvironment(registry) }).catch(error => ({ available: false, reason: error.message })),
        (async () => ({ connection: iosConnection.status(), ...await ios.listDevices() }))().catch(error => ({ available: false, code: error.code, reason: error.message, runtimes: [], deviceTypes: [], devices: [] }))
      ]);
      return { android, ios: remote };
    },
    saveAndroid(input) {
      if (!canManage() || input?.confirm !== true) throw fail('APPROVAL_REQUIRED', '请先允许本次控制台管理环境');
      if (typeof input.sdkRoot !== 'string' || !path.isAbsolute(input.sdkRoot) || !fs.existsSync(input.sdkRoot) || !fs.statSync(input.sdkRoot).isDirectory()) throw fail('ANDROID_SDK_MISSING', '请选择完整的 Android SDK 文件夹');
      writeJsonAtomic(path.join(registry.home, 'mobile-settings.json'), { androidSdkRoot: path.resolve(input.sdkRoot) });
      return { saved: true, sdkRoot: path.resolve(input.sdkRoot) };
    },
    async saveIos(input) {
      if (input?.confirm !== true) throw fail('APPROVAL_REQUIRED', '请确认远程 Mac 连接配置');
      const previous = iosConnection.load();
      const { confirm, ...fields } = input;
      return iosConnection.save({ ...fields, mode: 'ssh', privateKeyPath: fields.privateKeyPath || previous?.privateKeyPath, knownHostsPath: fields.knownHostsPath || previous?.knownHostsPath });
    },
    prepareAndroid(input) {
      if (!canManage() || input?.acceptLicenses !== true) throw fail('APPROVAL_REQUIRED', '请确认所选 Android SDK 包及其许可');
      if (androidJob.status === 'running') throw fail('JOB_BUSY', 'Android 组件正在准备');
      androidJob = { title: '准备 Android 运行环境', status: 'running', steps: [{ title: '安装所选 SDK 系统镜像', state: 'running' }], progress: 0 };
      promise = (async () => {
        try {
          const result = await createAndroidSetupService({ env: androidEnvironment(registry) }).prepareRuntime(input);
          if (!result.ready) throw fail('ANDROID_NOT_READY', 'Android 组件安装结束，但尚未通过检测');
          androidJob.status = 'ready'; androidJob.steps[0].state = 'ready'; androidJob.progress = 1;
        } catch (error) { androidJob.status = 'error'; androidJob.steps[0].state = 'error'; androidJob.message = error.message; }
      })();
      return structuredClone(androidJob);
    }
  };
}
