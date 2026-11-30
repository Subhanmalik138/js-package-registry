/**
 * Disk store for the registry.
 *
 * Layout under the data directory:
 *   packages/<name>/meta.json          packument (versions, dist-tags, time)
 *   packages/<name>/<version>.tgz      published tarballs
 *   tokens.json                         hashed auth tokens
 *
 * Writes are atomic (temp file + rename in the same directory) so a crash
 * can never leave a half-written packument or tarball behind.
 */
import fs from 'node:fs';
import path from 'node:path';
import { integrityOf, shasumOf } from './tarball.js';
import { isValidVersion } from './semver.js';

export const NAME_RE = /^(?:@([a-z0-9][a-z0-9-._~]*)\/)?([a-z0-9][a-z0-9-._~]*)$/;

export function isValidPackageName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && name.length <= 214;
}

function packageDir(dataDir, name) {
  // Scoped names (@scope/name) map to nested directories naturally.
  return path.join(dataDir, 'packages', ...name.split('/'));
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function atomicWriteBuffer(file, buffer) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, file);
}

export class RegistryStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(path.join(dataDir, 'packages'), { recursive: true });
  }

  // -- packuments -----------------------------------------------------------

  metaPath(name) {
    return path.join(packageDir(this.dataDir, name), 'meta.json');
  }

  tarballPath(name, version) {
    return path.join(packageDir(this.dataDir, name), `${version}.tgz`);
  }

  getPackument(name) {
    const file = this.metaPath(name);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  hasPackage(name) {
    return this.getPackument(name) !== null;
  }

  listPackages() {
    const root = path.join(this.dataDir, 'packages');
    const names = [];
    const walk = (dir, prefix) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
        } else if (entry.name === 'meta.json' && prefix) {
          names.push(prefix);
        }
      }
    };
    walk(root, '');
    return names.sort();
  }

  searchPackages(text) {
    const query = String(text || '').trim().toLowerCase();
    return this.listPackages()
      .map((name) => this.getPackument(name))
      .filter((meta) => {
        if (!meta) return false;
        if (!query) return true;
        const haystack = [
          meta.name,
          meta.description || '',
          ...(meta.keywords || []),
        ].join(' ').toLowerCase();
        return haystack.includes(query);
      });
  }

  /**
   * Store a new version. `manifest` is the package.json contents, `tarball`
   * the raw .tgz buffer. Throws when the name/version is invalid or the
   * version already exists (registries never silently overwrite a release).
   */
  saveVersion(name, manifest, tarball) {
    if (!isValidPackageName(name)) throw new Error(`Invalid package name: ${name}`);
    if (!isValidVersion(manifest.version)) {
      throw new Error(`Invalid version: ${manifest.version}`);
    }
    if (manifest.name !== name) {
      throw new Error(`Manifest name "${manifest.name}" does not match package "${name}"`);
    }
    const version = manifest.version;
    const dir = packageDir(this.dataDir, name);
    const existing = this.getPackument(name);
    if (existing?.versions?.[version]) {
      throw new Error(`Version ${version} of ${name} already exists`);
    }

    const now = new Date().toISOString();
    atomicWriteBuffer(this.tarballPath(name, version), tarball);

    const meta = existing || {
      name,
      description: manifest.description || '',
      keywords: manifest.keywords || [],
      'dist-tags': {},
      versions: {},
      time: { created: now },
    };
    meta.description = manifest.description || meta.description || '';
    if (manifest.keywords) meta.keywords = manifest.keywords;
    meta.versions[version] = {
      name,
      version,
      description: manifest.description || '',
      license: manifest.license || '',
      dependencies: manifest.dependencies || {},
      devDependencies: manifest.devDependencies || {},
      dist: {
        // npm-style path: /@scope/name/-/name-1.0.0.tgz (filename is unscoped)
        tarball: `/${name}/-/${name.split('/').pop()}-${version}.tgz`,
        shasum: shasumOf(tarball),
        integrity: integrityOf(tarball),
      },
    };
    meta.time[version] = now;
    // First publish, or a newer version, becomes `latest`.
    if (!meta['dist-tags'].latest) meta['dist-tags'].latest = version;
    atomicWriteJson(this.metaPath(name), meta);
    void dir;
    return meta;
  }

  getTarball(name, version) {
    const file = this.tarballPath(name, version);
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }

  /** Point a dist-tag (e.g. `latest`, `beta`) at a published version. */
  setDistTag(name, tag, version) {
    const meta = this.getPackument(name);
    if (!meta) throw new Error(`Unknown package: ${name}`);
    if (!meta.versions[version]) throw new Error(`Unknown version: ${name}@${version}`);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tag)) throw new Error(`Invalid dist-tag: ${tag}`);
    meta['dist-tags'][tag] = version;
    atomicWriteJson(this.metaPath(name), meta);
    return meta;
  }

  deleteVersion(name, version) {
    const meta = this.getPackument(name);
    if (!meta?.versions?.[version]) throw new Error(`Unknown version: ${name}@${version}`);
    fs.rmSync(this.tarballPath(name, version), { force: true });
    delete meta.versions[version];
    delete meta.time[version];
    for (const [tag, v] of Object.entries(meta['dist-tags'])) {
      if (v === version) delete meta['dist-tags'][tag];
    }
    if (Object.keys(meta.versions).length === 0) {
      fs.rmSync(packageDir(this.dataDir, name), { recursive: true, force: true });
      return null;
    }
    atomicWriteJson(this.metaPath(name), meta);
    return meta;
  }

  // -- tokens ---------------------------------------------------------------

  tokensPath() {
    return path.join(this.dataDir, 'tokens.json');
  }

  readTokens() {
    const file = this.tokensPath();
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  writeTokens(tokens) {
    atomicWriteJson(this.tokensPath(), tokens);
  }
}
