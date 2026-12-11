/**
 * Minimal dependency-free ZIP archive writer (STORE method 0 with IEEE CRC32).
 * Used for multi-track WAV stem bundles, `.dawproject`, and `.rmt.zip` archives.
 */

export interface ZipEntryInput {
  name: string;
  data: Uint8Array | string;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Bytes(data: Uint8Array): number {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function normalizeZipEntryName(raw: string): string {
  const cleaned = raw
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/^[a-zA-Z]:/, '');
  const parts = cleaned.split('/').filter((seg) => seg !== '' && seg !== '.' && seg !== '..');
  return parts.length > 0 ? parts.join('/') : 'file';
}

function deduplicateZipName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const slash = name.lastIndexOf('/');
  const dir = slash >= 0 ? name.slice(0, slash + 1) : '';
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  let n = 2;
  let candidate = `${dir}${stem}-${n}${ext}`;
  while (used.has(candidate)) {
    n++;
    candidate = `${dir}${stem}-${n}${ext}`;
  }
  used.add(candidate);
  return candidate;
}

export function buildZipArchive(entries: readonly ZipEntryInput[]): Uint8Array {
  if (entries.length > 0xFFFF) {
    throw new RangeError(`ZIP archive exceeds the 65,535 entry limit (got ${entries.length}).`);
  }
  const enc = new TextEncoder();
  const usedNames = new Set<string>();
  const prepared = entries.map((e) => {
    const safeName = deduplicateZipName(normalizeZipEntryName(e.name), usedNames);
    const nameBytes = enc.encode(safeName);
    if (nameBytes.length > 0xFFFF) {
      throw new RangeError(`ZIP entry filename exceeds 65,535 UTF-8 bytes: "${safeName.slice(0, 64)}…".`);
    }
    const dataBytes = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    if (dataBytes.byteLength > 0xFFFFFFFF) {
      throw new RangeError(`ZIP entry "${safeName}" exceeds the 4 GiB ZIP32 size limit.`);
    }
    return { nameBytes, dataBytes, crc: crc32Bytes(dataBytes), offset: 0 };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const p of prepared) {
    if (localTotal > 0xFFFFFFFF) {
      throw new RangeError('ZIP local header offset exceeds the 4 GiB ZIP32 limit.');
    }
    p.offset = localTotal;
    localTotal += 30 + p.nameBytes.length + p.dataBytes.byteLength;
    centralTotal += 46 + p.nameBytes.length;
  }
  if (centralTotal > 0xFFFFFFFF || localTotal > 0xFFFFFFFF) {
    throw new RangeError('ZIP central directory exceeds the 4 GiB ZIP32 limit.');
  }

  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const p of prepared) {
    view.setUint32(pos, 0x04034b50, true); pos += 4;
    view.setUint16(pos, 20, true); pos += 2;
    view.setUint16(pos, 0x0800, true); pos += 2; // UTF-8 filename flag
    view.setUint16(pos, 0, true); pos += 2;      // STORE
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0x5421, true); pos += 2;
    view.setUint32(pos, p.crc, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint16(pos, p.nameBytes.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    out.set(p.nameBytes, pos); pos += p.nameBytes.length;
    out.set(p.dataBytes, pos); pos += p.dataBytes.length;
  }

  const cdOffset = pos;
  for (const p of prepared) {
    view.setUint32(pos, 0x02014b50, true); pos += 4;
    view.setUint16(pos, 20, true); pos += 2;
    view.setUint16(pos, 20, true); pos += 2;
    view.setUint16(pos, 0x0800, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0x5421, true); pos += 2;
    view.setUint32(pos, p.crc, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint32(pos, p.dataBytes.length, true); pos += 4;
    view.setUint16(pos, p.nameBytes.length, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint16(pos, 0, true); pos += 2;
    view.setUint32(pos, 0, true); pos += 4;
    view.setUint32(pos, p.offset, true); pos += 4;
    out.set(p.nameBytes, pos); pos += p.nameBytes.length;
  }

  view.setUint32(pos, 0x06054b50, true); pos += 4;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, 0, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint16(pos, prepared.length, true); pos += 2;
  view.setUint32(pos, centralTotal, true); pos += 4;
  view.setUint32(pos, cdOffset, true); pos += 4;
  view.setUint16(pos, 0, true);
  return out;
}
