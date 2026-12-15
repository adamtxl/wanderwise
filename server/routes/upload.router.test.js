/*
  WP-03E.1 upload router tests. Synthetic fixtures and isolated
  mocks only: no real database, no real files. The handler is
  exercised with a fake pool/client and in-memory CSV streams.
*/
const { describe, expect, it } = require('vitest/dist/index.js');
const express = require('express');
const { Readable } = require('stream');
const { createRouter, createUploadHandler } = require('./upload.router');

const CSV = 'name,description,latitude,longitude\nPin A,desc,1.5,2.5\nPin B,desc2,3.5,4.5\n';

function fakeRes() {
  return {
    headersSent: false,
    statusCode: 200,
    body: undefined,
    sendCount: 0,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      this.headersSent = true;
      this.sendCount += 1;
      return this;
    },
    send(body) {
      this.body = body;
      this.headersSent = true;
      this.sendCount += 1;
      return this;
    },
  };
}

function fakeClient(failOn = {}) {
  const client = {
    queries: [],
    releaseCount: 0,
    releaseArgs: [],
    async query(sql) {
      client.queries.push(sql);
      const stage = sql.startsWith('INSERT') ? 'INSERT' : sql;
      if (failOn[stage]) throw new Error(`synthetic ${stage} failure with secret detail`);
      return {};
    },
    release(arg) {
      client.releaseCount += 1;
      client.releaseArgs.push(arg);
    },
  };
  return client;
}

function makeHandler({
  client,
  connectFails,
  csvText = CSV,
  streamFails,
  unlinkFails,
  limits,
} = {}) {
  const unlinked = [];
  let connectCount = 0;
  const handler = createUploadHandler({
    limits,
    pool: {
      connect: async () => {
        connectCount += 1;
        if (connectFails) throw new Error('synthetic connect failure');
        return client;
      },
    },
    createReadStream: () => {
      if (streamFails) {
        const s = new Readable({ read() {} });
        process.nextTick(() => s.emit('error', new Error('synthetic stream failure')));
        return s;
      }
      return Readable.from([csvText]);
    },
    unlink: async (p) => {
      unlinked.push(p);
      if (unlinkFails) throw new Error('synthetic unlink failure');
    },
  });
  return { handler, unlinked, connects: () => connectCount };
}

const req = () => ({ file: { path: '/tmp/synthetic-upload.csv' } });

describe('WP-03E.1 CSV transaction correctness', () => {
  it('1. successful transaction sends legacy success after COMMIT', async () => {
    const client = fakeClient();
    const { handler, unlinked } = makeHandler({ client });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('File uploaded and data inserted successfully');
    expect(client.queries[0]).toBe('BEGIN');
    expect(client.queries.at(-1)).toBe('COMMIT');
    expect(client.queries.filter((q) => q.startsWith('INSERT'))).toHaveLength(2);
    expect(unlinked).toHaveLength(1);
  });

  it('2. failed BEGIN returns JSON error, rolls back, no success', async () => {
    const client = fakeClient({ BEGIN: true });
    const { handler } = makeHandler({ client });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('UPLOAD_TRANSACTION_FAILED');
    expect(client.queries).toContain('ROLLBACK');
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('3. failed INSERT returns error after rollback, never 200', async () => {
    const client = fakeClient({ INSERT: true });
    const { handler } = makeHandler({ client });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('UPLOAD_TRANSACTION_FAILED');
    expect(client.queries).not.toContain('COMMIT');
  });

  it('4. failed COMMIT reports uncertain outcome, discards client', async () => {
    const client = fakeClient({ COMMIT: true });
    const { handler } = makeHandler({ client });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('UPLOAD_COMMIT_UNCERTAIN');
    expect(res.body.message).not.toMatch(/rolled back/i);
    expect(client.releaseArgs[0]).toBeInstanceOf(Error);
  });

  it('5. failed ROLLBACK reports rollback failure and discards client', async () => {
    const client = fakeClient({ INSERT: true, ROLLBACK: true });
    const { handler } = makeHandler({ client });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('UPLOAD_ROLLBACK_FAILED');
    expect(client.releaseArgs[0]).toBeInstanceOf(Error);
  });

  it('6. connection acquisition failure returns 503', async () => {
    const { handler, unlinked } = makeHandler({ connectFails: true });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('UPLOAD_DB_UNAVAILABLE');
    expect(unlinked).toHaveLength(1);
  });

  it('7. missing upload returns 400', async () => {
    const { handler } = makeHandler({ client: fakeClient() });
    const res = fakeRes();
    await handler({}, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('UPLOAD_MISSING_FILE');
  });

  it('8. CSV parse/stream failure returns 400 and cleans up', async () => {
    const bad = makeHandler({ client: fakeClient(), csvText: 'wrong,headers\n1,2\n' });
    const res1 = fakeRes();
    await bad.handler(req(), res1);
    expect(res1.statusCode).toBe(400);
    expect(res1.body.code).toBe('UPLOAD_PARSE_FAILED');
    expect(bad.unlinked).toHaveLength(1);

    const broken = makeHandler({ client: fakeClient(), streamFails: true });
    const res2 = fakeRes();
    await broken.handler(req(), res2);
    expect(res2.statusCode).toBe(400);
    expect(broken.unlinked).toHaveLength(1);
  });

  it('9. cleanup failure after successful commit keeps success', async () => {
    const client = fakeClient();
    const { handler } = makeHandler({ client, unlinkFails: true });
    const res = fakeRes();
    await handler(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('File uploaded and data inserted successfully');
  });

  it('10. exactly-once response and client release on failure paths', async () => {
    for (const failOn of [{ BEGIN: true }, { INSERT: true }, { COMMIT: true }]) {
      const client = fakeClient(failOn);
      const { handler } = makeHandler({ client });
      const res = fakeRes();
      await handler(req(), res);
      expect(res.sendCount).toBe(1);
      expect(client.releaseCount).toBe(1);
    }
  });

  it('F1. malformed CSV rejected 400 before acquiring a client', async () => {
    const cases = [
      'name,description,latitude,longitude\n',
      'name,description,latitude,longitude\nPin,desc,1.5\n',
      'name,description,latitude,longitude\nPin,desc,1.5,2.5,extra\n',
      'name,description,latitude,longitude\n"Pin,desc,1.5,2.5\n',
      'name,description,latitude,longitude\nPin,desc,91,2.5\n',
      'name,description,latitude,longitude\nPin,desc,1.5,-181\n',
      'name,description,latitude,longitude\nPin,desc,abc,2.5\n',
      'name,description,latitude,longitude\n,desc,1.5,2.5\n',
      'name,name,latitude,longitude\nPin,desc,1.5,2.5\n',
    ];
    for (const csvText of cases) {
      const made = makeHandler({ client: fakeClient(), csvText });
      const res = fakeRes();
      await made.handler(req(), res);
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('UPLOAD_PARSE_FAILED');
      expect(made.connects()).toBe(0);
      expect(made.unlinked).toHaveLength(1);
      expect(res.sendCount).toBe(1);
    }
  });

  it('F1. valid quoted CSV with commas, escaped quotes, multiline passes', async () => {
    const csvText =
      'name,description,latitude,longitude\n' +
      '"Pin, A","desc with ""quotes"" and\na second line",1.5,2.5\n';
    const client = fakeClient();
    const made = makeHandler({ client, csvText });
    const res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(200);
    expect(made.connects()).toBe(1);
    expect(client.queries.filter((q) => q.startsWith('INSERT'))).toHaveLength(1);
  });

  it('F2. non-decimal coordinate representations rejected 400 pre-DB', async () => {
    for (const bad of ['0x10', '0b11', '0o17', '1e2', 'NaN', 'Infinity', '+', '1.2.3']) {
      const csvText = `name,description,latitude,longitude\nPin,d,${bad},2.5\n`;
      const made = makeHandler({ client: fakeClient(), csvText });
      const res = fakeRes();
      await made.handler(req(), res);
      expect(res.statusCode).toBe(400);
      expect(made.connects()).toBe(0);
    }
    for (const good of ['0', '-0', '+45.5', '-90', '90.0', '.5', '180']) {
      const csvText = `name,description,latitude,longitude\nPin,d,${good === '180' ? '45' : good},${good === '180' ? '180' : '2.5'}\n`;
      const made = makeHandler({ client: fakeClient(), csvText });
      const res = fakeRes();
      await made.handler(req(), res);
      expect(res.statusCode).toBe(200);
    }
  });

  it('F3. file, row and record limits return 413 pre-DB; boundaries pass', async () => {
    const header = 'name,description,latitude,longitude\n';
    const row = 'Pin,d,1,2\n';
    const limits = { maxFileBytes: 200, maxRows: 2, maxRecordBytes: 60 };
    // file size
    let made = makeHandler({ client: fakeClient(), csvText: header + row.repeat(30), limits });
    let res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(413);
    expect(res.body.code).toBe('UPLOAD_TOO_LARGE');
    expect(made.connects()).toBe(0);
    expect(made.unlinked).toHaveLength(1);
    // row count
    made = makeHandler({
      client: fakeClient(),
      csvText: header + row.repeat(3),
      limits: { ...limits, maxFileBytes: 100000 },
    });
    res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(413);
    expect(made.connects()).toBe(0);
    // record size
    made = makeHandler({
      client: fakeClient(),
      csvText: header + `Pin,${'x'.repeat(80)},1,2\n`,
      limits: { ...limits, maxFileBytes: 100000 },
    });
    res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(413);
    expect(made.connects()).toBe(0);
    // boundary: exactly maxRows valid rows passes
    made = makeHandler({ client: fakeClient(), csvText: header + row.repeat(2), limits });
    res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(200);
    // documented defaults
    const { LIMITS } = require('./upload.router');
    expect(LIMITS).toEqual({
      maxFileBytes: 5 * 1024 * 1024,
      maxRows: 10000,
      maxRecordBytes: 64 * 1024,
    });
  });

  it('F3. record limit excludes LF/CRLF terminators, counts UTF-8 bytes', async () => {
    const header = 'name,description,latitude,longitude';
    // Build a data record of exactly N UTF-8 bytes.
    const recordOfBytes = (n, fill = 'x') => {
      const prefix = 'Pin,';
      const suffix = ',1,2';
      const fillBytes = n - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
      const repeats = Math.floor(fillBytes / Buffer.byteLength(fill));
      const remainder = fillBytes - repeats * Buffer.byteLength(fill);
      return prefix + fill.repeat(repeats) + 'x'.repeat(remainder) + suffix;
    };
    for (const terminator of ['\n', '\r\n']) {
      for (const [bytes, expected] of [
        [65536, 200],
        [65537, 413],
      ]) {
        const csvText = header + terminator + recordOfBytes(bytes) + terminator;
        expect(Buffer.byteLength(recordOfBytes(bytes))).toBe(bytes);
        const made = makeHandler({ client: fakeClient(), csvText });
        const res = fakeRes();
        await made.handler(req(), res);
        expect(res.statusCode).toBe(expected);
        if (expected === 413) expect(made.connects()).toBe(0);
      }
    }
    // Multibyte: é is 2 UTF-8 bytes; exactly 65536 bytes passes with CRLF.
    const csvText = header + '\r\n' + recordOfBytes(65536, 'é') + '\r\n';
    const made = makeHandler({ client: fakeClient(), csvText });
    const res = fakeRes();
    await made.handler(req(), res);
    expect(res.statusCode).toBe(200);
  });

  it('11. authentication and admin restrictions preserved', async () => {
    const app = express();
    let user = null;
    app.use((rq, rs, next) => {
      rq.user = user;
      rq.isAuthenticated = () => Boolean(user);
      next();
    });
    app.use('/api/upload-csv', createRouter({ pool: { connect: async () => fakeClient() } }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const { port } = server.address();
      const post = () => fetch(`http://127.0.0.1:${port}/api/upload-csv`, { method: 'POST' });
      expect((await post()).status).toBe(401);
      user = { id: 1, admin: false };
      expect((await post()).status).toBe(403);
    } finally {
      server.close();
    }
  });
});
