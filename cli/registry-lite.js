#!/usr/bin/env node
/**
 * registry-lite — CLI for the private npm-style package registry.
 *
 *   serve                          start the registry server
 *   publish [dir]                  publish a package directory
 *   install <name[@spec]>          download + extract a package into ./deps
 *   search <text>                  search the registry
 *   info <name>                    show versions and dist-tags
 *   unpublish <name@version>       delete one published version
 *   adduser                        create a token (server admin, local data dir)
 *   token list | revoke <id>       manage tokens (server admin)
 *
 * Options: --registry <url> (or REGISTRY_LITE_URL, default http://127.0.0.1:4873)
 *          --token <token>  (or REGISTRY_LITE_TOKEN)
 *          --data <dir>     (or REGISTRY_LITE_DATA, default ./registry-data)
 *          --port <n>       serve only, default 4873
 */
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../src/server.js';
import {
  publishDirectory, installPackage, searchRegistry, fetchPackument,
  createLocalToken, request,
} from '../src/client.js';
import { listTokens, revokeToken } from '../src/auth.js';
import { Registry } from '../src/registry.js';

const DEFAULT_REGISTRY = 'http://127.0.0.1:4873';
const DEFAULT_DATA = './registry-data';

function flagValue(args, name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const prefixed = args.find((a) => a.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : fallback;
}

function env(name, fallback) {
  return process.env[name] || fallback;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exitCode = 1;
}

function printUsage() {
  console.log(`registry-lite — private npm-style package registry

Usage: registry-lite <command> [options]

Commands:
  serve [--port N] [--host H] [--data DIR]   start the registry server
  publish [dir] [--tag TAG]                  publish a package directory (default: .)
  install <name[@spec]> [--dest DIR]         install a package into ./deps
  search <text>                              search packages
  info <name>                                show versions and dist-tags
  unpublish <name@version>                   delete a published version
  adduser [--scope publish|read] [--label X] create an auth token
  token list                                 list tokens (hashes hidden)
  token revoke <id>                          revoke a token

Options:
  --registry <url>   registry URL (env REGISTRY_LITE_URL, default ${DEFAULT_REGISTRY})
  --token <token>    auth token (env REGISTRY_LITE_TOKEN)
  --data <dir>       server data dir (env REGISTRY_LITE_DATA, default ${DEFAULT_DATA})
`);
}

async function cmdServe(args) {
  const port = Number(flagValue(args, '--port', '4873'));
  const host = flagValue(args, '--host', '127.0.0.1');
  const dataDir = flagValue(args, '--data', env('REGISTRY_LITE_DATA', DEFAULT_DATA));
  const app = createServer(dataDir, { port, host });
  const addr = await app.listen();
  console.log(`registry-lite listening on http://${addr.address}:${addr.port}`);
  console.log(`data directory: ${path.resolve(dataDir)}`);
  console.log('Press Ctrl+C to stop.');
  process.on('SIGINT', async () => {
    await app.close();
    process.exit(0);
  });
}

async function cmdPublish(args, opts) {
  const dir = path.resolve(args[0] || '.');
  const tag = flagValue(args, '--tag', null);
  if (!opts.token) return fail('publishing needs a token: pass --token or set REGISTRY_LITE_TOKEN');
  try {
    const version = await publishDirectory({ registryUrl: opts.registry, dir, token: opts.token, tag });
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    console.log(`published ${manifest.name}@${version} to ${opts.registry}`);
  } catch (err) {
    fail(err.message);
  }
}

async function cmdInstall(args, opts) {
  const specArg = args[0];
  if (!specArg) return fail('usage: registry-lite install <name[@spec]>');
  // Split name@spec, keeping scoped names intact: last '@' after position 0.
  const at = specArg.lastIndexOf('@');
  const name = at > 0 ? specArg.slice(0, at) : specArg;
  const spec = at > 0 ? specArg.slice(at + 1) : 'latest';
  const dest = flagValue(args, '--dest', 'deps');
  try {
    const { version, files } = await installPackage({
      registryUrl: opts.registry, name, spec, dest,
    });
    console.log(`installed ${name}@${version} into ${dest}/${name} (${files.length} files)`);
    console.log(`lockfile: ${path.join(dest, 'registry-lock.json')}`);
  } catch (err) {
    fail(err.message);
  }
}

async function cmdSearch(args, opts) {
  const text = args.join(' ');
  try {
    const results = await searchRegistry(opts.registry, text);
    if (results.length === 0) {
      console.log('no packages found');
      return;
    }
    for (const r of results) {
      console.log(`${r.name}@${r.version}${r.description ? ` — ${r.description}` : ''}`);
    }
  } catch (err) {
    fail(err.message);
  }
}

async function cmdInfo(args, opts) {
  const name = args[0];
  if (!name) return fail('usage: registry-lite info <name>');
  try {
    const doc = await fetchPackument(opts.registry, name);
    console.log(`${doc.name}`);
    if (doc.description) console.log(`  ${doc.description}`);
    console.log(`  dist-tags: ${Object.entries(doc['dist-tags']).map(([t, v]) => `${t}@${v}`).join(', ')}`);
    console.log(`  versions: ${Object.keys(doc.versions).sort().join(', ')}`);
  } catch (err) {
    fail(err.message);
  }
}

async function cmdUnpublish(args, opts) {
  const specArg = args[0];
  if (!specArg) return fail('usage: registry-lite unpublish <name@version>');
  const at = specArg.lastIndexOf('@');
  if (at <= 0) return fail('usage: registry-lite unpublish <name@version>');
  if (!opts.token) return fail('unpublishing needs a token: pass --token or set REGISTRY_LITE_TOKEN');
  const name = specArg.slice(0, at);
  const version = specArg.slice(at + 1);
  try {
    await request(`${opts.registry.replace(/\/$/, '')}/${name}/-/${version}`, {
      method: 'DELETE',
      token: opts.token,
    });
    console.log(`unpublished ${name}@${version}`);
  } catch (err) {
    fail(err.message);
  }
}

function cmdAdduser(args, opts) {
  const scope = flagValue(args, '--scope', 'publish');
  const label = flagValue(args, '--label', '');
  try {
    const { token, record } = createLocalToken(opts.data, { scope, label });
    console.log('Token created. It is shown once — save it now:');
    console.log(`  ${token}`);
    console.log(`  id: ${record.id}  scope: ${record.scope}${label ? `  label: ${label}` : ''}`);
    console.log(`  export REGISTRY_LITE_TOKEN=${token}`);
  } catch (err) {
    fail(err.message);
  }
}

function cmdToken(args, opts) {
  const sub = args[0];
  const registry = new Registry(opts.data);
  if (sub === 'list') {
    const tokens = listTokens(registry.store);
    if (tokens.length === 0) {
      console.log('no tokens');
      return;
    }
    for (const t of tokens) {
      console.log(`${t.id}  ${t.scope}  ${t.label || '(no label)'}  created ${t.createdAt}${t.lastUsedAt ? `  last used ${t.lastUsedAt}` : ''}`);
    }
  } else if (sub === 'revoke') {
    const id = args[1];
    if (!id) return fail('usage: registry-lite token revoke <id>');
    console.log(revokeToken(registry.store, id) ? `revoked ${id}` : `no token with id ${id}`);
  } else {
    fail('usage: registry-lite token <list|revoke>');
  }
}

async function main() {
  const [, , command, ...args] = process.argv;
  const opts = {
    registry: flagValue(args, '--registry', env('REGISTRY_LITE_URL', DEFAULT_REGISTRY)),
    token: flagValue(args, '--token', env('REGISTRY_LITE_TOKEN', null)),
    data: flagValue(args, '--data', env('REGISTRY_LITE_DATA', DEFAULT_DATA)),
  };
  switch (command) {
    case 'serve': await cmdServe(args); break;
    case 'publish': await cmdPublish(args, opts); break;
    case 'install': await cmdInstall(args, opts); break;
    case 'search': await cmdSearch(args, opts); break;
    case 'info': await cmdInfo(args, opts); break;
    case 'unpublish': await cmdUnpublish(args, opts); break;
    case 'adduser': cmdAdduser(args, opts); break;
    case 'token': cmdToken(args, opts); break;
    case '--help':
    case '-h':
    case undefined:
      printUsage();
      break;
    default:
      fail(`unknown command: ${command}`);
      printUsage();
  }
}

main().catch((err) => fail(err.message));
