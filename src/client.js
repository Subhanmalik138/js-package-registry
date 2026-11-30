/**
 * HTTP client used by the CLI: publish, install, search and info against
 * any registry-lite (or npm-compatible) server.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Registry, packDirectory } from './registry.js';
import { maxSatisfying } from './semver.js';
import { createToken } from './auth.js';

async function request(url, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed: ${res.status} ${res.statusText}`);
  }
  return data;
}

/** Fetch a packument from the registry. */
export async function fetchPackument(registryUrl, name) {
  return request(`${registryUrl.replace(/\/$/, '')}/${name}`);
}

/** Resolve a spec (tag or range) against a packument. Returns a version or null. */
export function resolveSpec(packument, spec = 'latest') {
  if (!packument) return null;
  if (spec === 'latest' || packument['dist-tags']?.[spec]) {
    const tagged = packument['dist-tags'][spec] || packument['dist-tags'].latest;
    if (tagged && packument.versions[tagged]) return tagged;
  }
  return maxSatisfying(Object.keys(packument.versions), spec);
}

/** Publish a directory to the registry. Returns the published version. */
export async function publishDirectory({ registryUrl, dir, token, tag = null }) {
  const { manifest, tarball } = packDirectory(dir);
  const payload = {
    _id: manifest.name,
    name: manifest.name,
    description: manifest.description || '',
    'dist-tags': { latest: manifest.version },
    versions: {
      [manifest.version]: {
        ...manifest,
        dist: { tarball: '', shasum: '', integrity: '' },
      },
    },
    _attachments: {
      [`${manifest.name}-${manifest.version}.tgz`]: {
        content_type: 'application/octet-stream',
        data: tarball.toString('base64'),
        length: tarball.length,
      },
    },
  };
  if (tag) payload['dist-tags'][tag] = manifest.version;
  await request(`${registryUrl.replace(/\/$/, '')}/${encodeURIComponent(manifest.name)}`, {
    method: 'PUT',
    token,
    body: payload,
  });
  return manifest.version;
}

/**
 * Install a package: resolve, download the tarball, extract it into
 * `<dest>/<name>` and record the resolved version in registry-lock.json.
 * Returns { name, version, files }.
 */
export async function installPackage({ registryUrl, name, spec = 'latest', dest = 'deps' }) {
  const { extractTarball } = await import('./tarball.js');
  const doc = await fetchPackument(registryUrl, name);
  const version = resolveSpec(doc, spec);
  if (!version) throw new Error(`No version of ${name} matches "${spec}"`);
  const entry = doc.versions[version];
  const tarRes = await fetch(entry.dist.tarball);
  if (!tarRes.ok) throw new Error(`Failed to download tarball: ${tarRes.status}`);
  const tgz = Buffer.from(await tarRes.arrayBuffer());
  const target = path.join(dest, name);
  fs.mkdirSync(target, { recursive: true });
  const files = await extractTarball(tgz, target);

  // Lockfile: one file per install root, merged across installs.
  const lockPath = path.join(dest, 'registry-lock.json');
  const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : {};
  lock[name] = {
    version,
    resolved: entry.dist.tarball,
    integrity: entry.dist.integrity,
  };
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  return { name, version, files };
}

/** Search the registry. Returns [{ name, version, description }]. */
export async function searchRegistry(registryUrl, text) {
  const data = await request(`${registryUrl.replace(/\/$/, '')}/-/v1/search?text=${encodeURIComponent(text)}`);
  return (data.objects || []).map((o) => o.package);
}

/** Create a token against a local data directory (server-admin command). */
export function createLocalToken(dataDir, options) {
  const registry = new Registry(dataDir);
  return createToken(registry.store, options);
}

export { request };
