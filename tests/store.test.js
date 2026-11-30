import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  createTar, gzipTar, parseTar, listTarball, extractTarball, integrityOf,
} from '../src/tarball.js';
import { RegistryStore, isValidPackageName } from '../src/store.js';

describe('tarball', () => {
  it('round-trips files through tar + gzip', () => {
    const tgz = gzipTar(createTar([
      { name: 'package/package.json', data: Buffer.from('{"name":"x"}') },
      { name: 'package/index.js', data: Buffer.from('module.exports = 1;\n') },
      { name: 'package/empty.txt', data: Buffer.from('') },
    ]));
    const entries = parseTar(gunzipSync(tgz));
    assert.equal(entries.length, 3);
    assert.equal(entries[0].name, 'package/package.json');
    assert.equal(entries[0].data.toString(), '{"name":"x"}');
    assert.equal(entries[2].size, 0);
    assert.deepEqual(
      listTarball(tgz).map((e) => e.name),
      ['package/package.json', 'package/index.js', 'package/empty.txt'],
    );
  });

  it('extracts into a directory and rejects traversal entries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-tar-'));
    const tgz = gzipTar(createTar([
      { name: 'package/a.txt', data: Buffer.from('hello') },
    ]));
    const out = await extractTarball(tgz, dir);
    assert.deepEqual(out, ['package/a.txt']);
    assert.equal(fs.readFileSync(path.join(dir, 'package/a.txt'), 'utf8'), 'hello');

    const evil = gzipTar(createTar([
      { name: '../escape.txt', data: Buffer.from('x') },
    ]));
    await assert.rejects(() => extractTarball(evil, dir), /Unsafe tar entry/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('produces npm-style integrity strings', () => {
    assert.match(integrityOf(Buffer.from('abc')), /^sha512-[A-Za-z0-9+/=]+$/);
  });
});

describe('RegistryStore', () => {
  let dir;
  let store;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-store-'));
    store = new RegistryStore(dir);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const manifest = (over = {}) => ({
    name: 'hello-world', version: '1.0.0', description: 'demo', ...over,
  });
  const tgz = () => gzipTar(createTar([{ name: 'package.json', data: '{}' }]));

  it('validates package names', () => {
    assert.equal(isValidPackageName('hello-world'), true);
    assert.equal(isValidPackageName('@scope/pkg'), true);
    assert.equal(isValidPackageName('Hello'), false);
    assert.equal(isValidPackageName('has space'), false);
    assert.equal(isValidPackageName(''), false);
  });

  it('publishes, reads back and lists packages', () => {
    const meta = store.saveVersion('hello-world', manifest(), tgz());
    assert.equal(meta['dist-tags'].latest, '1.0.0');
    assert.equal(meta.versions['1.0.0'].dist.integrity.startsWith('sha512-'), true);
    assert.equal(store.hasPackage('hello-world'), true);
    assert.deepEqual(store.listPackages(), ['hello-world']);
    assert.ok(store.getTarball('hello-world', '1.0.0') instanceof Buffer);
  });

  it('refuses to overwrite an existing version', () => {
    store.saveVersion('hello-world', manifest(), tgz());
    assert.throws(
      () => store.saveVersion('hello-world', manifest(), tgz()),
      /already exists/,
    );
  });

  it('rejects mismatched manifest names and bad versions', () => {
    assert.throws(() => store.saveVersion('hello-world', manifest({ name: 'other' }), tgz()), /does not match/);
    assert.throws(() => store.saveVersion('hello-world', manifest({ version: '1.0' }), tgz()), /Invalid version/);
  });

  it('tracks dist-tags and deletes versions', () => {
    store.saveVersion('hello-world', manifest(), tgz());
    store.saveVersion('hello-world', manifest({ version: '1.1.0' }), tgz());
    store.setDistTag('hello-world', 'beta', '1.1.0');
    let meta = store.getPackument('hello-world');
    assert.equal(meta['dist-tags'].beta, '1.1.0');
    assert.equal(meta['dist-tags'].latest, '1.0.0'); // latest stays on first publish

    store.deleteVersion('hello-world', '1.0.0');
    meta = store.getPackument('hello-world');
    assert.equal(meta.versions['1.0.0'], undefined);
    assert.equal(meta['dist-tags'].latest, undefined); // tag pointed at the deleted version
    store.deleteVersion('hello-world', '1.1.0');
    assert.equal(store.hasPackage('hello-world'), false);
  });

  it('searches by name, description and keywords', () => {
    store.saveVersion('hello-world', manifest({ keywords: ['greeting'] }), tgz());
    store.saveVersion('other-pkg', manifest({ name: 'other-pkg', version: '2.0.0', description: 'unrelated' }), tgz());
    assert.equal(store.searchPackages('greet').length, 1);
    assert.equal(store.searchPackages('hello').length, 1);
    assert.equal(store.searchPackages('').length, 2);
    assert.equal(store.searchPackages('zzz').length, 0);
  });

  it('persists tokens across instances', () => {
    store.writeTokens([{ id: 'abc', hash: 'deadbeef', scope: 'publish' }]);
    const again = new RegistryStore(dir);
    assert.equal(again.readTokens().length, 1);
    assert.equal(again.readTokens()[0].id, 'abc');
  });
});
