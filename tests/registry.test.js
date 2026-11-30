import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry, packDirectory } from '../src/registry.js';
import { createToken, verifyToken, revokeToken, listTokens, bearerToken } from '../src/auth.js';
import { createTar, gzipTar } from '../src/tarball.js';

describe('Registry', () => {
  let dir;
  let registry;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-core-'));
    registry = new Registry(dir);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const manifest = (over = {}) => ({ name: 'demo', version: '1.0.0', description: 'demo pkg', ...over });
  const tgz = () => gzipTar(createTar([{ name: 'package/index.js', data: 'x' }]));

  it('publishes and resolves latest, tags and ranges', () => {
    registry.publish('demo', manifest(), tgz());
    registry.publish('demo', manifest({ version: '1.2.0' }), tgz());
    registry.publish('demo', manifest({ version: '2.0.0-beta.1' }), tgz());
    registry.setTag('demo', 'beta', '2.0.0-beta.1');

    assert.equal(registry.resolve('demo', 'latest').version, '1.0.0');
    assert.equal(registry.resolve('demo', 'beta').version, '2.0.0-beta.1');
    assert.equal(registry.resolve('demo', '^1.0.0').version, '1.2.0');
    assert.equal(registry.resolve('demo', '2.0.0').version, null);
    assert.equal(registry.resolve('demo', '>=2.0.0-beta.1').version, '2.0.0-beta.1');
    assert.equal(registry.resolve('missing', 'latest'), null);
    assert.deepEqual(registry.listVersions('demo'), ['1.0.0', '1.2.0', '2.0.0-beta.1']);
  });

  it('returns packuments with absolute tarball URLs', () => {
    registry.publish('demo', manifest(), tgz());
    const doc = registry.packument('demo', 'http://localhost:4873');
    assert.equal(doc.versions['1.0.0'].dist.tarball, 'http://localhost:4873/demo/-/demo-1.0.0.tgz');
    assert.equal(registry.packument('missing'), null);
  });

  it('unpublishes a version and then the whole package', () => {
    registry.publish('demo', manifest(), tgz());
    registry.publish('demo', manifest({ version: '1.1.0' }), tgz());
    registry.unpublish('demo', '1.0.0');
    assert.deepEqual(registry.listVersions('demo'), ['1.1.0']);
    registry.unpublish('demo');
    assert.equal(registry.resolve('demo', 'latest'), null);
    assert.throws(() => registry.unpublish('demo', '9.9.9'), /Unknown version/);
  });

  it('searches published packages', () => {
    registry.publish('demo', manifest({ keywords: ['test'] }), tgz());
    assert.equal(registry.search('test').length, 1);
    assert.equal(registry.search('demo')[0].name, 'demo');
    assert.equal(registry.search('nope').length, 0);
  });

  it('packs a directory into a publishable tarball', () => {
    const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-pkg-'));
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'mypkg', version: '0.1.0' }));
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = {};');
    fs.mkdirSync(path.join(pkgDir, 'node_modules', 'junk'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'node_modules', 'junk', 'x.js'), 'junk');
    const { manifest: m, tarball } = packDirectory(pkgDir);
    assert.equal(m.name, 'mypkg');
    registry.publish('mypkg', m, tarball);
    assert.equal(registry.resolve('mypkg', 'latest').version, '0.1.0');
    fs.rmSync(pkgDir, { recursive: true, force: true });
  });
});

describe('auth tokens', () => {
  let dir;
  let registry;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-auth-'));
    registry = new Registry(dir);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('creates, verifies and revokes tokens', () => {
    const { token, record } = createToken(registry.store, { scope: 'publish', label: 'ci' });
    assert.match(token, /^rl_[0-9a-f]{32}$/);
    assert.equal(record.scope, 'publish');
    assert.equal(verifyToken(registry.store, token).id, record.id);
    assert.equal(verifyToken(registry.store, 'rl_00000000000000000000000000000000'), null);
    assert.equal(verifyToken(registry.store, 'not-a-token'), null);

    // The stored record never contains the plaintext token.
    const listed = listTokens(registry.store);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].token, undefined);
    assert.equal(listed[0].hash, undefined);

    assert.equal(revokeToken(registry.store, record.id), true);
    assert.equal(verifyToken(registry.store, token), null);
    assert.equal(revokeToken(registry.store, record.id), false);
  });

  it('rejects invalid scopes', () => {
    assert.throws(() => createToken(registry.store, { scope: 'admin' }), /Invalid token scope/);
  });

  it('extracts Bearer tokens from headers', () => {
    assert.equal(bearerToken({ authorization: 'Bearer rl_abc' }), 'rl_abc');
    assert.equal(bearerToken({}), null);
    assert.equal(bearerToken({ authorization: 'Basic xyz' }), null);
  });
});
