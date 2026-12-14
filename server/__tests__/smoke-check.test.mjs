/*
  WP-01B smoke-check regression tests. Executes the real
  .github/scripts/smoke-check.sh against throwaway HTTP servers on
  ephemeral 127.0.0.1 ports. No external network is touched.
*/
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '.github',
  'scripts',
  'smoke-check.sh'
);

let server;

function startServer(handler) {
  return new Promise((resolve) => {
    server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}/healthz`);
    });
  });
}

function respond(status, body, headers = {}) {
  return (req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(body);
  };
}

function runSmoke(url, attempts = 1, delay = 0) {
  return new Promise((resolve) => {
    execFile(
      'bash',
      [script, url, String(attempts), String(delay)],
      { timeout: 30000 },
      (error, stdout, stderr) => {
        resolve({
          code: error ? error.code : 0,
          stdout,
          stderr,
        });
      }
    );
  });
}

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
});

describe('smoke-check.sh', () => {
  it('passes on HTTP 200 with top-level status ok', async () => {
    const url = await startServer(respond(200, '{"status":"ok"}'));
    const result = await runSmoke(url);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Smoke check passed');
  });

  it.each([
    ['HTTP 202 with ok body', 202, '{"status":"ok"}', {}],
    ['HTTP 302 with ok body', 302, '{"status":"ok"}', { Location: '/healthz' }],
    [
      'HTTP 200 with nested ok but top-level unavailable',
      200,
      '{"status":"unavailable","db":{"status":"ok"}}',
      {},
    ],
    ['HTTP 200 with malformed JSON containing ok', 200, 'not json "status":"ok"', {}],
    ['HTTP 503 unavailable', 503, '{"status":"unavailable"}', {}],
    ['HTTP 200 with non-object JSON', 200, '"ok"', {}],
  ])('fails on %s', async (_name, status, body, headers) => {
    const url = await startServer(respond(status, body, headers));
    const result = await runSmoke(url, 2, 0);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Post-deployment smoke check failed');
  });

  it('fails on network failure', async () => {
    const url = await startServer(respond(200, '{"status":"ok"}'));
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
    const result = await runSmoke(url, 2, 0);
    expect(result.code).toBe(1);
  });

  it('passes when the endpoint recovers during retries', async () => {
    let calls = 0;
    const url = await startServer((req, res) => {
      calls += 1;
      if (calls < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"status":"unavailable"}');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"status":"ok"}');
      }
    });
    const result = await runSmoke(url, 5, 0);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('attempt 3');
  });
});
