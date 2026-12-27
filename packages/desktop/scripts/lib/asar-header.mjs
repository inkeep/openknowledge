import { closeSync, openSync, readSync } from 'node:fs';

export const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;

export function readAsarHeader(asarPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) < 16) {
      throw new Error('file is shorter than the 16-byte asar header prefix');
    }
    const jsonSize = prefix.readUInt32LE(12);
    if (jsonSize === 0 || jsonSize > MAX_ASAR_HEADER_BYTES) {
      throw new Error(
        `implausible asar header length (${jsonSize} bytes) — file is not a valid asar`,
      );
    }
    const json = Buffer.alloc(jsonSize);
    if (readSync(fd, json, 0, jsonSize, 16) < jsonSize) {
      throw new Error(`asar header truncated (wanted ${jsonSize} bytes)`);
    }
    return JSON.parse(json.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

export function listAsarHeaderPaths(header) {
  const paths = [];
  const visit = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const path = prefix === '' ? name : `${prefix}/${name}`;
      paths.push(path);
      if (typeof entry === 'object' && entry !== null && 'files' in entry) visit(entry, path);
    }
  };
  visit(header, '');
  return paths.sort();
}

export function readAsarFile(asarPath, header, path) {
  const entry = path.split('/').reduce((node, name) => node?.files?.[name], header);
  if (entry === undefined || entry.unpacked || !/^\d+$/.test(entry.offset)) {
    throw new Error(`${path} is not a file packed in ${asarPath}`);
  }
  const fd = openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(8);
    if (readSync(fd, prefix, 0, 8, 0) !== 8) throw new Error('Truncated ASAR header.');
    const position = 8 + prefix.readUInt32LE(4) + Number(entry.offset);
    const bytes = Buffer.alloc(entry.size);
    if (
      !Number.isSafeInteger(position) ||
      readSync(fd, bytes, 0, entry.size, position) !== entry.size
    )
      throw new Error(`Truncated ${path} in ASAR.`);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
