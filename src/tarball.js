/**
 * Minimal ustar tar writer/reader + gzip, built on Node's zlib.
 * Only what a package registry needs: pack a directory into a .tgz,
 * list entries, and extract safely (no path traversal).
 */
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK = 512;

function headerBuffer(name, size, mode = 0o644, mtime = Math.floor(Date.now() / 1000)) {
  const buf = Buffer.alloc(BLOCK);
  const writeStr = (offset, length, value) => {
    buf.write(value, offset, Math.min(length, Buffer.byteLength(value)), 'utf8');
  };
  // Split long names into ustar prefix + name.
  let prefix = '';
  let shortName = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.lastIndexOf('/', 100);
    if (idx > 0 && Buffer.byteLength(name.slice(0, idx)) <= 155) {
      prefix = name.slice(0, idx);
      shortName = name.slice(idx + 1);
    }
  }
  writeStr(0, 100, shortName);
  buf.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  buf.write('0000000\0', 108, 8, 'ascii'); // uid
  buf.write('0000000\0', 116, 8, 'ascii'); // gid
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  buf.write(mtime.toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  buf.write('        ', 148, 8, 'ascii'); // checksum placeholder
  buf.write('0', 156, 1, 'ascii'); // regular file
  writeStr(257, 6, 'ustar');
  buf.write('00', 263, 2, 'ascii');
  writeStr(345, 155, prefix);
  // Checksum: sum of all header bytes with the checksum field as spaces.
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return buf;
}

/** Build an uncompressed tar archive from [{ name, data: Buffer, mode? }]. */
export function createTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    chunks.push(headerBuffer(entry.name, data.length, entry.mode));
    chunks.push(data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(BLOCK * 2)); // end-of-archive marker
  return Buffer.concat(chunks);
}

/** gzip a tar buffer into a .tgz buffer. */
export function gzipTar(tarBuffer) {
  return gzipSync(tarBuffer);
}

/** Parse a tar buffer into [{ name, size, mode, data }]. Throws on bad input. */
export function parseTar(tarBuffer) {
  const entries = [];
  let offset = 0;
  while (offset + BLOCK <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // end marker
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const mode = parseInt(header.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim() || '644', 8);
    const type = String.fromCharCode(header[156]);
    offset += BLOCK;
    const data = tarBuffer.subarray(offset, offset + size);
    offset += size + ((BLOCK - (size % BLOCK)) % BLOCK);
    if (type === '0' || type === '\0') {
      entries.push({ name: fullName, size, mode, data: Buffer.from(data) });
    }
    // Other types (directories '5', long-name 'L') are skipped; directory
    // entries carry no data and GNU long names are avoided by the writer.
  }
  return entries;
}

/** List entries of a .tgz buffer without extracting. */
export function listTarball(tgzBuffer) {
  return parseTar(gunzipSync(tgzBuffer)).map(({ name, size, mode }) => ({ name, size, mode }));
}

/** Is `name` safe to extract (no absolute paths, no `..` escape)? */
export function isSafeEntryName(name) {
  if (!name || name.startsWith('/') || name.startsWith('\\')) return false;
  return !name.split('/').includes('..');
}

/**
 * Extract a .tgz buffer into `destDir` (created if needed).
 * Returns the list of extracted relative paths. Throws on unsafe entries.
 */
export async function extractTarball(tgzBuffer, destDir) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const entries = parseTar(gunzipSync(tgzBuffer));
  const extracted = [];
  for (const entry of entries) {
    if (!isSafeEntryName(entry.name)) {
      throw new Error(`Unsafe tar entry: ${entry.name}`);
    }
    const target = path.resolve(destDir, entry.name);
    if (!target.startsWith(path.resolve(destDir) + path.sep) && target !== path.resolve(destDir)) {
      throw new Error(`Tar entry escapes destination: ${entry.name}`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, entry.data, { mode: entry.mode });
    extracted.push(entry.name);
  }
  return extracted;
}

/** npm-style integrity string: `sha512-<base64>`. */
export function integrityOf(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
}

/** Hex SHA-256 of a buffer (used for the `shasum` field). */
export function shasumOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
