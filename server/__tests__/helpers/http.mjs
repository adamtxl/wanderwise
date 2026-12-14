/* global Buffer */
// eslint.config.mjs gives .mjs files no Node globals, so they are declared here.
//
// Minimal HTTP client for the route tests. node:http (not fetch) so tests can
// send any Host, X-Forwarded-*, Content-Encoding or malformed body. Binds and
// connects only to 127.0.0.1.
import http from 'node:http';

export async function listen(app) {
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const { port } = server.address();
  return {
    server,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * @param {number} port
 * @param {{ method?: string, path: string, headers?: Record<string, string>,
 *   body?: string | Buffer, json?: unknown }} options
 */
export function send(port, { method = 'GET', path, headers = {}, body, json }) {
  const allHeaders = { ...headers };
  let payload = body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    if (!Object.keys(allHeaders).some((h) => h.toLowerCase() === 'content-type')) {
      allHeaders['Content-Type'] = 'application/json';
    }
  }
  if (payload !== undefined) {
    allHeaders['Content-Length'] = String(Buffer.byteLength(payload));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: allHeaders, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text === '' ? null : JSON.parse(text);
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, body: parsed });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
