/**
 * Registry core: the domain operations the HTTP server and CLI both use.
 * Storage stays in RegistryStore; this layer owns validation, resolution
 * and the packument shape clients see.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RegistryStore, isValidPackageName } from './store.js';
import { createTar, gzipTar } from './tarball.js';
import { maxSatisfying, sortVersions, isValidVersion } from './semver.js';

const SKIP_DIRS = new Set(['node_modules', '.git']);

export class Registry {
  constructor(dataDir) {
    this.store = new RegistryStore(dataDir);
  }

  // -- publishing -----------------------------------------------------------

  /**
   * Publish a version. `manifest` is the package.json object, `tarball` the
   * raw .tgz buffer. `tag` defaults to "latest" only for the first publish;
   * later publishes leave existing tags alone unless a tag is given.
   */
  publish(name, manifest, tarball, tag = null) {
    if (!isValidPackageName(name)) throw new Error(`Invalid package name: ${name}`);
    if (!manifest || typeof manifest !== 'object') throw new Error('Missing manifest');
    if (!isValidVersion(manifest.version)) throw new Error(`Invalid version: ${manifest.version}`);
    if (!Buffer.isBuffer(tarball) || tarball.length === 0) {
      throw new Error('Missing tarball');
    }
    const hadPackage = this.store.hasPackage(name);
    const meta = this.store.saveVersion(name, manifest, tarball);
    if (tag) {
      this.store.setDistTag(name, tag, manifest.version);
    } else if (!hadPackage) {
      // First publish already set `latest` in the store.
    }
    return meta;
  }

  unpublish(name, version = null) {
    if (version) return this.store.deleteVersion(name, version);
    const meta = this.store.getPackument(name);
    if (!meta) throw new Error(`Unknown package: ${name}`);
    for (const v of Object.keys(meta.versions)) {
      this.store.deleteVersion(name, v);
    }
    return null;
  }

  setTag(name, tag, version) {
    return this.store.setDistTag(name, tag, version);
  }

  // -- reading --------------------------------------------------------------

  /**
   * Packument with absolute tarball URLs for `baseUrl`
   * (e.g. "http://localhost:4873"). Returns null for unknown packages.
   */
  packument(name, baseUrl = '') {
    const meta = this.store.getPackument(name);
    if (!meta) return null;
    const copy = JSON.parse(JSON.stringify(meta));
    if (baseUrl) {
      const base = baseUrl.replace(/\/$/, '');
      for (const v of Object.values(copy.versions)) {
        v.dist.tarball = base + v.dist.tarball;
      }
    }
    return copy;
  }

  /**
   * Resolve a spec ("latest", a tag, or a semver range) to a version entry.
   * Returns { version, manifest } or null when nothing matches.
   */
  resolve(name, spec = 'latest') {
    const meta = this.store.getPackument(name);
    if (!meta) return null;
    const versions = Object.keys(meta.versions);
    let version = null;
    if (spec === 'latest' || meta['dist-tags'][spec]) {
      version = meta['dist-tags'][spec] || meta['dist-tags'].latest;
      if (version && !meta.versions[version]) version = null;
    }
    if (!version) {
      version = maxSatisfying(versions, spec);
    }
    if (!version) return null;
    return { version, manifest: meta.versions[version] };
  }

  latestVersion(name) {
    const meta = this.store.getPackument(name);
    return meta?.['dist-tags']?.latest ?? null;
  }

  listVersions(name) {
    const meta = this.store.getPackument(name);
    if (!meta) return null;
    return sortVersions(Object.keys(meta.versions));
  }

  search(text) {
    return this.store.searchPackages(text).map((meta) => ({
      name: meta.name,
      version: meta['dist-tags'].latest,
      description: meta.description || '',
      keywords: meta.keywords || [],
    }));
  }
}

// -- packaging ---------------------------------------------------------------

/** Collect the files of a package directory into tar entries (package/...). */
export function collectPackageFiles(dir) {
  const entries = [];
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(current, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        const full = path.join(current, entry.name);
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        entries.push({
          name: `package/${relPath}`,
          data: fs.readFileSync(full),
          mode: 0o644,
        });
      }
    }
  };
  walk(dir, '');
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Build a publishable .tgz from a directory containing package.json.
 * Returns { manifest, tarball }.
 */
export function packDirectory(dir) {
  const manifestPath = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`No package.json in ${dir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.name || !manifest.version) {
    throw new Error('package.json must have name and version');
  }
  const entries = collectPackageFiles(dir);
  if (entries.length === 0) throw new Error(`Nothing to publish in ${dir}`);
  return { manifest, tarball: gzipTar(createTar(entries)) };
}
