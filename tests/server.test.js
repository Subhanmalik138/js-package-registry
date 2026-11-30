import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { createToken } from '../src/auth.js';
import { createTar, gzipTar } from '../src/tarball.js';

describe('HTTP registry server', () => {
  let dir;
  let app;
  let base;
  let publishToken;
  let readToken;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-http-'));
    app = createServer(dir, { port: 0, host: '127.0.0.1' });
    const addr = await app.listen();
    base = `http://127.0.0.1:${addr.port}`;
    publishToken = createToken(app.registry.store, { scope: 'publish', label: 'ci' }).token;
    readToken = createToken(app.registry.store, { scope: 'read', label: 'ro' }).token;
  });

  after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const publishPayload = (version = '1.0.0') => {
    const tgz = gzipTar(createTar([{ name: 'package/index.js', data: 'module.exports = 1;' }]));
    return {
      _id: 'demo',
      name: 'demo',
      description: 'demo pkg',
      'dist-tags': { latest: version },
      versions: {
        [version]: {
          name: 'demo', version, description: 'demo pkg',
          dependencies: {}, dist: { tarball: '', shasum: '', integrity: '' },
        },
      },
      _attachments: {
        'demo-1.0.0.tgz': { content_type: 'application/octet-stream', data: tgz.toString('base64'), length: tgz.length },
      },
    };
  };

  it('answers ping and whoami', async () => {
    const ping = await fetch(`${base}/-/ping`);
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { ok: true });

    const who = await fetch(`${base}/-/whoami`, { headers: { Authorization: `Bearer ${publishToken}` } });
    assert.equal(who.status, 200);
    assert.equal((await who.json()).scope, 'publish');

    const anon = await fetch(`${base}/-/whoami`);
    assert.equal(anon.status, 401);
  });

  it('requires a publish token to publish', async () => {
    const noAuth = await fetch(`${base}/demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(publishPayload()),
    });
    assert.equal(noAuth.status, 401);

    const readOnly = await fetch(`${base}/demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readToken}` },
      body: JSON.stringify(publishPayload()),
    });
    assert.equal(readOnly.status, 403);
  });

  it('publishes, serves the packument and tarball, then unpublishes', async () => {
    const pub = await fetch(`${base}/demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${publishToken}` },
      body: JSON.stringify(publishPayload()),
    });
    assert.equal(pub.status, 201);
    assert.equal((await pub.json()).id, 'demo@1.0.0');

    const docRes = await fetch(`${base}/demo`);
    assert.equal(docRes.status, 200);
    const doc = await docRes.json();
    assert.equal(doc['dist-tags'].latest, '1.0.0');
    assert.equal(doc.versions['1.0.0'].dist.tarball, `${base}/demo/-/demo-1.0.0.tgz`);

    const tarRes = await fetch(`${base}/demo/-/demo-1.0.0.tgz`);
    assert.equal(tarRes.status, 200);
    assert.ok((await tarRes.arrayBuffer()).byteLength > 0);

    // A second publish of the same version conflicts.
    const dup = await fetch(`${base}/demo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${publishToken}` },
      body: JSON.stringify(publishPayload()),
    });
    assert.equal(dup.status, 409);

    const search = await fetch(`${base}/-/v1/search?text=demo`);
    assert.equal(search.status, 200);
    const found = await search.json();
    assert.equal(found.total, 1);
    assert.equal(found.objects[0].package.name, 'demo');

    const del = await fetch(`${base}/demo/-/1.0.0`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${publishToken}` },
    });
    assert.equal(del.status, 200);

    const gone = await fetch(`${base}/demo`);
    assert.equal(gone.status, 404);
  });

  it('returns 404 for unknown packages and routes', async () => {
    const res = await fetch(`${base}/no-such-pkg`);
    assert.equal(res.status, 404);
    const bad = await fetch(`${base}/definitely/not/a/route`);
    assert.equal(bad.status, 404);
  });
});
