// AgentOS 插件 —— 最小 ISO9660 + Rock Ridge 写入器（cloud-init NoCloud seed）。
//
// 为什么手写：官方云镜像靠 NoCloud 数据源免交互装机，需要一个卷标为 "cidata"、
// 内含 user-data / meta-data 的 seed。插件零依赖，因此这里用纯 Node 生成
// 结构上足够标准的 ISO：Linux 内核 iso9660 驱动靠根目录 "." 记录 System Use
// 区里的 SP 条目识别 Rock Ridge，用 NM 条目拿到真实小写文件名，PX 给出权限。
// 目录只有一层（根目录 + 若干文件），Path Table 只含根记录。
//
// 布局（2048B/扇区）：
//   16: PVD  17: Volume Descriptor Terminator
//   18: Type-L Path Table  19: Type-M Path Table
//   20: 根目录 extent  21..: 文件 extent（按序，各自补齐到扇区）

const SECTOR = 2048;
const SPACED = (text, length) => (String(text) + ' '.repeat(length)).slice(0, length);

function both32(value) {
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(value >>> 0, 0);
  buf.writeUInt32BE(value >>> 0, 4);
  return buf;
}

function both16(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(value & 0xFFFF, 0);
  buf.writeUInt16BE(value & 0xFFFF, 2);
  return buf;
}

function isoDate(date) {
  return Buffer.from([
    date.getFullYear() - 1900,
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    0 // GMT 偏移（以 15 分钟为单位）：0 = 本机时区未知，取 0
  ]);
}

/** System Use 区条目（Rock Ridge）。 */
function rrEntry(sig, body) {
  const header = Buffer.from([sig.charCodeAt(0), sig.charCodeAt(1), 0, 1]);
  const payload = Buffer.from(body);
  const total = header.length + payload.length;
  header[2] = total;
  return Buffer.concat([header, payload]);
}

const rrSP = () => rrEntry('SP', Buffer.from([0xBE, 0xEF, 0x00]));
const rrER = () => rrEntry('ER', Buffer.concat([Buffer.from([10, 0, 0, 1]), Buffer.from('RRIP_1991A')]));
const rrPX = ({ mode, inode = 1 }) => {
  const body = Buffer.alloc(40);
  body.writeUInt32LE(mode, 0); body.writeUInt32BE(mode, 4);   // POSIX mode
  body.writeUInt32LE(1, 8); body.writeUInt32BE(1, 12);        // nlink
  body.writeUInt32LE(0, 16); body.writeUInt32BE(0, 20);       // uid
  body.writeUInt32LE(0, 24); body.writeUInt32BE(0, 28);       // gid
  both32(inode).copy(body, 32);
  return rrEntry('PX', body);
};
const rrNM = (name) => rrEntry('NM', Buffer.concat([Buffer.from([0x00]), Buffer.from(name, 'ascii')]));
const rrRR = () => rrEntry('RR', Buffer.from([0x09])); // PX | NM

/**
 * 目录记录。name: null（"."）/".."/ISO 标识；su: System Use 字节。
 * 记录总长（含 SU）必须为偶数，否则补一个 0 字节。
 */
function dirRecord({ identifier, extent, size, flags, su = Buffer.alloc(0), date }) {
  const idBytes = identifier === null
    ? Buffer.from([0x00])
    : identifier === '..'
      ? Buffer.from([0x01])
      : Buffer.from(identifier, 'ascii');
  const head = Buffer.alloc(33);
  head[0] = 0; // 回填
  head[1] = 0; // 扩展属性长度
  Buffer.concat([both32(extent)]).copy(head, 2);   // BP2-9  extent（both-endian）
  Buffer.concat([both32(size)]).copy(head, 10);    // BP10-17 数据长度
  isoDate(date).copy(head, 18);                    // BP19-25 记录时间
  head[25] = flags;                                // BP26 文件标志（0=文件 2=目录）
  head[26] = 0;                                    // BP27 file unit size
  head[27] = 0;                                    // BP28 interleave gap
  both16(1).copy(head, 28);                        // BP29-32 卷序号 = 1
  head[32] = idBytes.length;                       // BP33 文件标识长度
  const base = Buffer.concat([head, idBytes]);
  const padded = base.length % 2 === 1 ? Buffer.concat([base, Buffer.alloc(1)]) : base;
  const record = Buffer.concat([padded, su]);
  if (record.length % 2 === 1) {
    const fixed = Buffer.concat([record, Buffer.alloc(1)]);
    fixed[0] = fixed.length;
    return fixed;
  }
  record[0] = record.length;
  return record;
}

/** 8.3 化：Rock Ridge NM 承载真实小写名，这里只需确定性的合规替身。 */
function dosName(name) {
  const upper = name.toUpperCase().replace(/[^A-Z0-9._]/g, '_');
  const dot = upper.indexOf('.');
  const base = (dot < 0 ? upper : upper.slice(0, dot)).slice(0, 8) || 'FILE';
  const ext = dot < 0 ? '' : upper.slice(dot + 1, dot + 4).replace(/\./g, '');
  return ext ? `${base}.${ext};1` : `${base}.;1`;
}

/**
 * 生成 seed ISO。
 * @param {Array<{name:string, content:string|Buffer}>} files Flat ASCII names; longNames enables Windows-readable ISO level-2 names.
 * @returns {Buffer}
 */
export function buildSeedIso({ volumeId = 'cidata', files, now = () => new Date(), longNames = false } = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('seed ISO 至少需要一个文件');
  const date = now();

  // 文件 extent 从 21 号扇区开始
  const extents = [];
  let nextLba = 21;
  for (const file of files) {
    if(longNames && !/^[a-z0-9_][a-z0-9_.-]{0,29}$/i.test(file.name))throw new Error('ISO level-2 filename must be flat ASCII and at most 30 characters');
    const data = Buffer.isBuffer(file.content) ? Buffer.from(file.content) : Buffer.from(String(file.content), 'utf8');
    const sectors = Math.max(1, Math.ceil(data.length / SECTOR));
    extents.push({ ...file, data, extent: nextLba, size: data.length });
    nextLba += sectors;
  }
  const rootDirLba = 20;
  // Readers such as libarchive probe at least 24 sectors. Pad small seeds to 64 KiB.
  const totalSectors = Math.max(32, nextLba);

  // 根目录记录：. .. + 文件。"." 与 ".." 的 size 必须等于目录 extent 自身大小，
  // 而大小又取决于记录总长 —— 两遍构建（先占位再回填）。
  const dotSu = Buffer.concat([rrSP(), rrER(), rrRR(), rrPX({ mode: 0o40555 }), rrNM('.')]);
  const dotdotSu = Buffer.concat([rrRR(), rrPX({ mode: 0o40555 })]);
  function buildRootDir(dirSize) {
    const records = [
      dirRecord({ identifier: null, extent: rootDirLba, size: dirSize, flags: 2, su: dotSu, date }),
      dirRecord({ identifier: '..', extent: rootDirLba, size: dirSize, flags: 2, su: dotdotSu, date })
    ];
    for (const file of extents) {
      records.push(dirRecord({
        identifier: longNames ? file.name.toUpperCase()+';1' : dosName(file.name),
        extent: file.extent,
        size: file.size,
        flags: 0,
        su: Buffer.concat([rrRR(), rrPX({ mode: 0o100600, inode: file.extent }), rrNM(longNames ? file.name.toUpperCase() : file.name)]),
        date
      }));
    }
    const rootDir = Buffer.concat(records);
    return Buffer.concat([rootDir, Buffer.alloc((SECTOR - (rootDir.length % SECTOR)) % SECTOR)]);
  }
  const rootDirPadded = buildRootDir(0);
  const rootDirFinal = buildRootDir(rootDirPadded.length);
  if (rootDirFinal.length > SECTOR) throw new Error('seed ISO root directory exceeds one sector');

  // Root identifier: one NUL byte, followed by even-byte padding.
  function pathTable(bigEndian) {
    const record = Buffer.alloc(10);
    record[0] = 1;
    record[1] = 0;
    if (bigEndian) record.writeUInt32BE(rootDirLba, 2);
    else record.writeUInt32LE(rootDirLba, 2);
    record.writeUInt16BE(1, 6); // 父目录号 = 1（根）
    if (bigEndian) record.writeUInt16BE(1, 6);
    else record.writeUInt16LE(1, 6);
    return Buffer.concat([record, Buffer.alloc(SECTOR - record.length)]);
  }
  const pathL = pathTable(false);
  const pathM = pathTable(true);
  const pathTableSize = 10;

  // PVD
  const pvd = Buffer.alloc(SECTOR, 0);
  pvd[0] = 1;
  Buffer.from('CD001', 'ascii').copy(pvd, 1);
  pvd[6] = 1;
  pvd.write(SPACED('AGENTOS', 32), 8, 'ascii');
  pvd.write(SPACED(volumeId, 32), 40, 'ascii');
  both32(totalSectors).copy(pvd, 80);
  both16(1).copy(pvd, 120);
  both16(1).copy(pvd, 124);
  const blockSize = Buffer.alloc(4);
  blockSize.writeUInt16LE(SECTOR, 0);
  blockSize.writeUInt16BE(SECTOR, 2);
  blockSize.copy(pvd, 128);
  const ptSize = Buffer.alloc(8);
  ptSize.writeUInt32LE(pathTableSize, 0);
  ptSize.writeUInt32BE(pathTableSize, 4);
  ptSize.copy(pvd, 132);
  pvd.writeUInt32LE(18, 140);
  pvd.writeUInt32BE(19, 148);
  // ECMA-119 root directory record: bytes 156..189 (zero based).
  const rootRecord = dirRecord({ identifier: null, extent: rootDirLba, size: rootDirPadded.length, flags: 2, su: Buffer.alloc(0), date });
  rootRecord.copy(pvd, 156);
  pvd.write(SPACED('', 128), 190, 'ascii');
  pvd.write(SPACED('agentos-plugin', 128), 318, 'ascii');
  pvd.write(SPACED('agentos-plugin', 128), 446, 'ascii');
  pvd.write(SPACED('AgentOS NoCloud', 128), 574, 'ascii');
  pvd.write(SPACED('', 37), 702, 'ascii');
  pvd.write(SPACED('', 37), 739, 'ascii');
  pvd.write(SPACED('', 37), 776, 'ascii');
  const dateText = (d) => `${String(d.getFullYear()).padStart(4, '0')}${String(d.getMonth() + 1).padStart(2, '0')}` +
    `${String(d.getDate()).padStart(2, '0')}${String(d.getHours()).padStart(2, '0')}` +
    `${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}` +
    '00\x00';
  Buffer.from(dateText(date), 'ascii').copy(pvd, 813);
  Buffer.from(dateText(date), 'ascii').copy(pvd, 830);
  Buffer.from('0000000000000000\x00', 'ascii').copy(pvd, 847);
  Buffer.from(dateText(date), 'ascii').copy(pvd, 864);
  pvd[881] = 1;

  const terminator = Buffer.alloc(SECTOR, 0);
  terminator[0] = 255;
  Buffer.from('CD001', 'ascii').copy(terminator, 1);
  terminator[6] = 1;

  const parts = [Buffer.alloc(16 * SECTOR), pvd, terminator, pathL, pathM, rootDirFinal];
  for (const file of extents) {
    parts.push(file.data);
    parts.push(Buffer.alloc(Math.max(SECTOR, Math.ceil(file.data.length / SECTOR) * SECTOR) - file.data.length));
  }
  const written = parts.reduce((size, part) => size + part.length, 0);
  parts.push(Buffer.alloc(totalSectors * SECTOR - written));
  return Buffer.concat(parts);
}

/** 生成 NoCloud user-data / meta-data（root 密码 + 可选 SSH 公钥）。 */
export function cloudInitFiles({ instanceId, hostname, rootPassword, sshPublicKey = null }) {
  const keys = [sshPublicKey].filter(Boolean).map((key) => `      - ${String(key).trim()}`);
  const userData = [
    '#cloud-config',
    `hostname: ${hostname}`,
    'users:',
    '  - name: root',
    '    lock_passwd: false',
    ...(keys.length ? ['    ssh_authorized_keys:', ...keys] : []),
    `ssh_pwauth: ${keys.length ? 'false' : 'true'}`,
    'chpasswd:',
    '  expire: false',
    '  users:',
    '    - name: root',
    `      password: ${rootPassword}`,
    'runcmd:',
    '  - sed -i -E "s/^#?(PermitRootLogin).*/\\1 yes/" /etc/ssh/sshd_config || true',
    '  - systemctl restart sshd || service ssh restart || true',
    ''
  ].join('\n');
  const metaData = `instance-id: ${instanceId}\nlocal-hostname: ${hostname}\n`;
  return [
    { name: 'user-data', content: userData },
    { name: 'meta-data', content: metaData }
  ];
}
