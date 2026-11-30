import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from '../src/server.js';
import { createToken } from '../src/auth.js';
import {
  publishDirectory, installPackage, searchRegistry, resolveSpec,
} from '../src/client.js';

const run = promisify(execFile);

describe('client: publish -> install round trip', () => {
  let dir;
  let app;
  let base;
  let token;
  let pkgDir;
  let workDir;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-cli-'));
    app = createServer(dir, { port: 0, host: '127.0.0.1' });
    const addr = await app.listen();
    base = `http://127.0.0.1:${addr.port}`;
    token = createToken(app.registry.store, { scope: 'publish', label: 'test' }).token;

    pkgDir = path.join(dir, 'mypkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'mypkg', version: '1.0.0', description: 'test package',
    }));
    fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = 42;\n');
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-cli-work-'));
  });

  after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('publishes a directory and installs it back', async () => {
    const version = await publishDirectory({ registryUrl: base, dir: pkgDir, token });
    assert.equal(version, '1.0.0');

    const installed = await installPackage({
      registryUrl: base, name: 'mypkg', spec: '^1.0.0', dest: path.join(workDir, 'deps'),
    });
    assert.equal(installed.version, '1.0.0');
    assert.ok(installed.files.includes('package/index.js'));
    assert.equal(
      fs.readFileSync(path.join(workDir, 'deps', 'mypkg', 'package', 'index.js'), 'utf8'),
      'module.exports = 42;\n',
    );

    const lock = JSON.parse(fs.readFileSync(path.join(workDir, 'deps', 'registry-lock.json'), 'utf8'));
    assert.equal(lock.mypkg.version, '1.0.0');
    assert.match(lock.mypkg.integrity, /^sha512-/);

    const found = await searchRegistry(base, 'test package');
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'mypkg');
  });

  it('fails to install an unsatisfiable range', async () => {
    await assert.rejects(
      () => installPackage({ registryUrl: base, name: 'mypkg', spec: '^2.0.0', dest: path.join(workDir, 'deps2') }),
      /No version of mypkg matches/,
    );
  });
});

describe('resolveSpec', () => {
  it('prefers tags, then the highest satisfying version', () => {
    const doc = {
      'dist-tags': { latest: '1.0.0', beta: '2.0.0-beta.1' },
      versions: { '1.0.0': {}, '1.2.0': {}, '2.0.0-beta.1': {} },
    };
    assert.equal(resolveSpec(doc, 'latest'), '1.0.0');
    assert.equal(resolveSpec(doc, 'beta'), '2.0.0-beta.1');
    assert.equal(resolveSpec(doc, '^1.0.0'), '1.2.0');
    assert.equal(resolveSpec(doc, '^3.0.0'), null);
    assert.equal(resolveSpec(null, 'latest'), null);
  });
});

describe('CLI binary', () => {
  const cli = new URL('../cli/registry-lite.js', import.meta.url).pathname;

  it('prints usage with no command', async () => {
    const { stdout } = await run(process.execPath, [cli]);
    assert.match(stdout, /registry-lite/);
    assert.match(stdout, /publish/);
  });

  it('adduser creates a token and token list shows it', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-cli-adduser-'));
    const { stdout } = await run(process.execPath, [cli, 'adduser', '--data', dataDir, '--scope', 'read', '--label', 'ci']);
    assert.match(stdout, /rl_[0-9a-f]{32}/);
    const { stdout: list } = await run(process.execPath, [cli, 'token', 'list', '--data', dataDir]);
    assert.match(list, /read/);
    assert.match(list, /ci/);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('exits non-zero on an unknown command', async () => {
    await assert.rejects(() => run(process.execPath, [cli, 'nope']), /unknown command/);
  });
});
