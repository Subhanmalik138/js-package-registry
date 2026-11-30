/**
 * HTTP server speaking the npm registry protocol subset.
 *
 *   GET  /:pkg                        packument (abbreviated? full — npm clients accept full)
 *   GET  /:pkg/-/:file.tgz            tarball download
 *   PUT  /:pkg                        publish (npm publish payload, base64 tarball)
 *   DELETE /:pkg/-/:version           unpublish one version
 *   GET  /-/v1/search?text=...        search
 *   GET  /-/ping                      liveness
 *   GET  /-/whoami                    token owner label
 *
 * Writes (PUT/DELETE) require a Bearer token with the `publish` scope;
 * reads are public. Scoped packages (@scope/name) are supported in routes.
 */
import http from 'node:http';
import { Registry } from './registry.js';
import { verifyToken, touchToken, bearerToken } from './auth.js';
import { isValidPackageName } from './store.js';

const MAX_BODY_BYTES = 50 * 1024 * 1024; // 50 MB publish payload cap

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

export function createServer(dataDir, { port = 4873, host = '127.0.0.1' } = {}) {
  const registry = new Registry(dataDir);

  const baseUrl = (req) => {
    const proto = req.socket.encrypted ? 'https' : 'http';
    return `${proto}://${req.headers.host}`;
  };

  const requirePublishScope = (req, res) => {
    const token = verifyToken(registry.store, bearerToken(req.headers));
    if (!token) {
      sendError(res, 401, 'Authentication required: send a Bearer token');
      return null;
    }
    if (token.scope !== 'publish') {
      sendError(res, 403, 'Token scope "read" cannot publish');
      return null;
    }
    touchToken(registry.store, token);
    return token;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      // -- meta endpoints ---------------------------------------------------
      if (req.method === 'GET' && pathname === '/-/ping') {
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && pathname === '/-/whoami') {
        const token = verifyToken(registry.store, bearerToken(req.headers));
        if (!token) return sendError(res, 401, 'Authentication required');
        return sendJson(res, 200, { username: token.label || token.id, scope: token.scope });
      }
      if (req.method === 'GET' && pathname === '/-/v1/search') {
        const results = registry.search(url.searchParams.get('text') || '');
        return sendJson(res, 200, {
          objects: results.map((r) => ({ package: r })),
          total: results.length,
        });
      }

      // -- tarball download -------------------------------------------------
      const tarballMatch = /^\/(@[^/]+\/[^/]+|[^/]+)\/-\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && tarballMatch) {
        const [, name, file] = tarballMatch;
        // Filename is <unscoped-name>-<version>.tgz
        const base = `${name.split('/').pop()}-`;
        if (!file.startsWith(base) || !file.endsWith('.tgz')) {
          return sendError(res, 404, `Tarball not found: ${file}`);
        }
        const version = file.slice(base.length, -'.tgz'.length);
        const buf = registry.store.getTarball(name, version);
        if (!buf) return sendError(res, 404, `Tarball not found: ${name}@${version}`);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length,
        });
        return res.end(buf);
      }

      // -- publish ----------------------------------------------------------
      if (req.method === 'PUT' && /^\/(@[^/]+\/[^/]+|[^/]+)$/.test(pathname)) {
        const name = pathname.slice(1);
        if (!requirePublishScope(req, res)) return;
        if (!isValidPackageName(name)) return sendError(res, 400, `Invalid package name: ${name}`);
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const version = body['dist-tags']?.latest || Object.keys(body.versions || {})[0] || null;
        if (!version || !body.versions?.[version]) {
          return sendError(res, 400, 'Publish payload must include versions and dist-tags');
        }
        const entry = body.versions[version];
        const attachment = Object.values(body._attachments || {})[0];
        if (!attachment?.data) return sendError(res, 400, 'Publish payload must include a tarball attachment');
        const tarball = Buffer.from(attachment.data, 'base64');
        const manifest = {
          name,
          version,
          description: entry.description || body.description || '',
          keywords: entry.keywords || body.keywords || [],
          license: entry.license || body.license || '',
          dependencies: entry.dependencies || {},
          devDependencies: entry.devDependencies || {},
        };
        const meta = registry.publish(name, manifest, tarball, body['dist-tags']?.latest ? null : undefined);
        // Apply every dist-tag the client sent (npm publishes send latest).
        for (const [tag, v] of Object.entries(body['dist-tags'] || {})) {
          if (v === version) registry.setTag(name, tag, v);
        }
        return sendJson(res, 201, { ok: true, id: `${name}@${version}`, rev: meta.time[version] });
      }

      // -- unpublish one version --------------------------------------------
      const deleteMatch = /^\/(@[^/]+\/[^/]+|[^/]+)\/-\/([^/]+)$/.exec(pathname);
      if (req.method === 'DELETE' && deleteMatch) {
        const [, name, version] = deleteMatch;
        if (!requirePublishScope(req, res)) return;
        try {
          registry.unpublish(name, version);
        } catch (err) {
          return sendError(res, 404, err.message);
        }
        return sendJson(res, 200, { ok: true });
      }

      // -- packument ---------------------------------------------------------
      const pkgMatch = /^\/(@[^/]+\/[^/]+|[^/]+)$/.exec(pathname);
      if (req.method === 'GET' && pkgMatch) {
        const name = pkgMatch[1];
        const doc = registry.packument(name, baseUrl(req));
        if (!doc) return sendError(res, 404, `Package not found: ${name}`);
        return sendJson(res, 200, doc);
      }

      return sendError(res, 404, `Unknown route: ${req.method} ${pathname}`);
    } catch (err) {
      if (err instanceof SyntaxError) return sendError(res, 400, 'Invalid JSON body');
      if (/already exists/.test(err.message)) return sendError(res, 409, err.message);
      if (/Invalid (package name|version)/.test(err.message)) return sendError(res, 400, err.message);
      return sendError(res, 500, err.message);
    }
  });

  return {
    server,
    registry,
    listen() {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
