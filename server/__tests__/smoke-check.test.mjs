/*
  WP-01B smoke-check regression tests. Executes the real
  .github/scripts/smoke-check.sh against throwaway HTTP servers on
  ephemeral 127.0.0.1 ports. No external network is touched.
*/
import { execFile } from 'node:child_process';
import http from 'node:http';
import process from 'node:process';
import net from 'node:net';
import { Buffer } from 'node:buffer';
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
      { timeout: 30000, env: { ...process.env, EXPECTED_CONTRACT: 'legacy' } },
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
    expect(result.stdout).toContain('Smoke verification failed');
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

describe('smoke-check.sh v2 contract', () => {
  function runV2(url, token = 'test-token') {
    return new Promise((resolve) => {
      execFile('bash', [script, url, '2', '0'],
        { timeout: 30000, env: { ...process.env, EXPECTED_CONTRACT: 'v2', READINESS_TOKEN: token } },
        (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
    });
  }
  it('v2 passes with marker, nonce echo, fresh checked_at', async () => {
    const url = await startServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'X-Health-Contract': '2', 'Content-Type': 'application/json' });
        return res.end('{"status":"ok"}');
      }
      expect(req.headers['x-readiness-token']).toBe('test-token');
      res.writeHead(200, { 'X-Health-Contract': '2', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', contract: 2, nonce: req.headers['x-readiness-nonce'], checked_at: new Date().toISOString() }));
    });
    expect((await runV2(url)).code).toBe(0);
  });
  it('v2 fails on legacy SPA HTML and never sends credential', async () => {
    let sawToken = false;
    const url = await startServer((req, res) => {
      if (req.headers['x-readiness-token']) sawToken = true;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>spa</html>');
    });
    expect((await runV2(url)).code).toBe(1);
    expect(sawToken).toBe(false);
  });
  it('v2 fails on stale checked_at', async () => {
    const url = await startServer((req, res) => {
      res.writeHead(200, { 'X-Health-Contract': '2', 'Content-Type': 'application/json' });
      if (req.url === '/healthz') return res.end('{"status":"ok"}');
      res.end(JSON.stringify({ status: 'ok', contract: 2, nonce: req.headers['x-readiness-nonce'], checked_at: new Date(Date.now() - 3600000).toISOString() }));
    });
    expect((await runV2(url)).code).toBe(1);
  });
});

describe('F2 strict capability probe', () => {
  function runV2b(url) {
    return new Promise((resolve) => {
      execFile('bash', [script, url, '1', '0'],
        { timeout: 30000, env: { ...process.env, EXPECTED_CONTRACT: 'v2', READINESS_TOKEN: 'synthetic-credential' } },
        (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
    });
  }
  it.each([
    ['503 with marker', 503, '{"status":"unavailable"}', 'application/json'],
    ['302 with marker', 302, '{"status":"ok"}', 'application/json'],
    ['200 HTML with marker', 200, '<html>spa</html>', 'text/html'],
  ])('%s fails with zero credential transmission', async (_n, status, body, type) => {
    let sawToken = false;
    const url = await startServer((req, res) => {
      if (req.headers['x-readiness-token']) sawToken = true;
      if (req.url === '/readyz') {
        res.writeHead(200, { 'X-Health-Contract': '2', 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok', contract: 2, nonce: req.headers['x-readiness-nonce'], checked_at: new Date().toISOString() }));
      }
      res.writeHead(status, { 'X-Health-Contract': '2', 'Content-Type': type, Location: '/healthz' });
      res.end(body);
    });
    expect((await runV2b(url)).code).toBe(1);
    expect(sawToken).toBe(false);
  });
});

describe('F5 capability marker parsing', () => {
  function rawServer(headerLines) {
    return new Promise((resolve) => {
      server = net.createServer((socket) => {
        let data = '';
        socket.on('data', (chunk) => {
          data += chunk;
          if (!data.includes('\r\n\r\n')) return;
          const isReadyz = data.startsWith('GET /readyz');
          if (isReadyz) server.sawToken = /x-readiness-token/i.test(data);
          const nonce = (data.match(/x-readiness-nonce:\s*(\S+)/i) || [])[1];
          const body = isReadyz
            ? JSON.stringify({ status: 'ok', contract: 2, nonce, checked_at: new Date().toISOString() })
            : '{"status":"ok"}';
          const headers = isReadyz ? ['X-Health-Contract: 2'] : headerLines;
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n${headers.join('\r\n')}${headers.length ? '\r\n' : ''}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
          );
        });
      });
      server.sawToken = false;
      server.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${server.address().port}`)
      );
    });
  }
  function runContract(url, contract) {
    return new Promise((resolve) => {
      execFile('bash', [script, url, '1', '0'],
        { timeout: 30000, env: { ...process.env, EXPECTED_CONTRACT: contract, READINESS_TOKEN: 'synthetic-credential' } },
        (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
    });
  }
  it.each([
    ['compact marker legacy must fail', ['X-Health-Contract:2'], 'legacy', 1],
    ['trailing garbage v2 must fail', ['X-Health-Contract: 2 extra'], 'v2', 1],
    ['conflicting markers v2 must fail', ['X-Health-Contract: 2', 'X-Health-Contract:1'], 'v2', 1],
    ['duplicate identical v2 must fail', ['X-Health-Contract: 2', 'X-Health-Contract: 2'], 'v2', 1],
    ['empty marker v2 must fail', ['X-Health-Contract:'], 'v2', 1],
    ['empty marker legacy must fail', ['X-Health-Contract: '], 'legacy', 1],
    ['valid compact v2 passes', ['X-Health-Contract:2'], 'v2', 0],
    ['mixed-case name v2 passes', ['x-HeAlTh-CoNtRaCt: 2'], 'v2', 0],
    ['absent marker legacy passes', [], 'legacy', 0],
    ['extra 2 v2 must fail', ['X-Health-Contract: extra 2'], 'v2', 1],
    ['1 2 v2 must fail', ['X-Health-Contract: 1 2'], 'v2', 1],
    ['none legacy must fail', ['X-Health-Contract: none'], 'legacy', 1],
    ['none v2 must fail', ['X-Health-Contract: none'], 'v2', 1],
  ])('%s', async (_n, headers, contract, expected) => {
    const url = await rawServer(headers);
    const result = await runContract(url, contract);
    expect(result.code).toBe(expected);
    if (expected !== 0) expect(server.sawToken).toBe(false);
  });
});
