# registry-lite

A private, zero-dependency npm-style package registry in Node.js: publish versioned tarballs, resolve semver ranges, and install packages — with scoped auth tokens and a small CLI. Run it on your own machine or a small server to share internal packages without paying for a hosted registry.

## Features

- **npm protocol subset** — `PUT /:pkg` publish, `GET /:pkg` packument, `GET /:pkg/-/:file.tgz` tarball download, `DELETE /:pkg/-/:version`, `GET /-/v1/search`, `GET /-/ping`, `GET /-/whoami`. Works with plain `curl` and with the bundled CLI.
- **Real semver engine** — strict SemVer 2.0.0 parsing plus `^`, `~`, x-ranges, comparator sets, hyphen ranges and `||` unions, with npm's prerelease rule (a prerelease only matches a range that mentions a prerelease of the same version).
- **Content-addressed storage** — tarballs are stored with SHA-512 integrity and SHA-256 shasum, packuments are written atomically (temp file + rename), and a published version can never be silently overwritten.
- **Scoped tokens** — `publish` and `read` scopes; only SHA-256 hashes are stored, verification is timing-safe, and tokens can be revoked.
- **Hand-rolled tar** — a minimal ustar writer/reader with gzip (Node's `zlib`), plus path-traversal-safe extraction.
- **CLI install with lockfile** — installs resolve a range, download the tarball and record the exact version + integrity in `registry-lock.json`.

## Quick start

```bash
# Start the server (data lives in ./registry-data)
node cli/registry-lite.js serve --port 4873

# In another terminal: create a token (shown once — save it)
node cli/registry-lite.js adduser --scope publish --label ci
export REGISTRY_LITE_TOKEN=rl_...

# Publish a package (any directory with a package.json)
node cli/registry-lite.js publish ./my-package

# Install it elsewhere
node cli/registry-lite.js install my-package@^1.0.0
node cli/registry-lite.js info my-package
node cli/registry-lite.js search my
```

Environment variables: `REGISTRY_LITE_URL` (default `http://127.0.0.1:4873`), `REGISTRY_LITE_TOKEN`, `REGISTRY_LITE_DATA` (default `./registry-data`).

## Design decisions

1. **Zero dependencies.** Everything — HTTP, tar, gzip, crypto, semver — is Node built-ins. A registry is infrastructure; it should not break because a dependency did.
2. **Files, not a database.** Packuments are JSON files and tarballs are files on disk, so the whole registry is inspectable with `ls` and backable-up with `cp`. Atomic renames keep it crash-safe without a WAL.
3. **npm-compatible wire format.** Publish payloads use the same `_attachments` + `dist-tags` shape npm clients send, so the server can be exercised with `curl` and extended to real npm clients later.
4. **Tokens are hashed, never stored in plaintext.** A leaked `tokens.json` does not leak usable credentials.
5. **Prereleases follow npm's rule**, not raw semver ordering: `^1.0.0` never resolves to `2.0.0-beta.1`, even though it sorts below `2.0.0`.

## Project layout

```
src/
  semver.js    SemVer 2.0.0 parse/compare + range matching
  tarball.js   minimal ustar writer/reader, gzip, integrity hashes
  store.js     atomic disk store: packuments, tarballs, tokens
  auth.js      scoped token creation/verification/revocation
  registry.js  domain core: publish, resolve, search, pack a directory
  server.js    HTTP server (npm protocol subset)
  client.js    HTTP client used by the CLI
  index.js     public entry point
cli/
  registry-lite.js   the CLI (serve/publish/install/search/info/unpublish/adduser/token)
tests/               node:test suites (run with npm test)
```

## Running tests

```bash
npm test
```

44 tests covering the semver engine, tar round-trips and traversal rejection, store atomicity and dist-tags, auth tokens, the HTTP server (publish → fetch → unpublish over real HTTP), and the CLI end to end.

## API

```js
import { createServer, Registry } from 'registry-lite';

// Embed the server
const app = createServer('./registry-data', { port: 4873 });
await app.listen();

// Or use the domain core directly
const registry = new Registry('./registry-data');
registry.publish('demo', { name: 'demo', version: '1.0.0' }, tarballBuffer);
registry.resolve('demo', '^1.0.0'); // { version: '1.0.0', manifest: {...} }
```

## License

MIT
