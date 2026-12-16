const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const pool = require('../modules/pool');
const { rejectUnauthenticated, requireAdmin } = require('../modules/authentication-middleware');

// Bounded resource use for the 512 MB Fly machine (F3).
const LIMITS = {
  maxFileBytes: 5 * 1024 * 1024,
  maxRows: 10000,
  maxRecordBytes: 64 * 1024,
};

const upload = multer({
  dest: 'uploads/',
  limits: { fileSize: LIMITS.maxFileBytes, files: 1 },
});

class UploadLimitError extends Error {}

const REQUIRED_COLUMNS = ['name', 'description', 'latitude', 'longitude'];

// WP-03E.1: success is sent only after COMMIT succeeds. Errors use
// the proposed WP-03B contract shape { code, message } with generic
// messages; database errors, SQL, uploaded data and filesystem
// paths never reach the client.
function sendError(res, status, code, message) {
  if (res.headersSent) return;
  res.status(status).json({ code, message });
}

// Structural quoting validation csv-parser does not perform:
// unterminated quoted fields, quotes inside unquoted fields, and
// characters after a closing quote are malformed.
function hasValidQuoting(text) {
  let inQuotes = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1; // escaped quote
        } else {
          inQuotes = false;
          const next = text[i + 1];
          if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') {
            return false;
          }
        }
      }
    } else if (ch === '"') {
      if (!fieldStart) return false;
      inQuotes = true;
      fieldStart = false;
    } else if (ch === ',' || ch === '\n' || ch === '\r') {
      fieldStart = true;
    } else {
      fieldStart = false;
    }
  }
  return !inQuotes;
}

function validateRows(headers, rows) {
  if (!headers) return false;
  const seen = new Set();
  for (const h of headers) {
    if (seen.has(h)) return false;
    seen.add(h);
  }
  if (REQUIRED_COLUMNS.some((c) => !seen.has(c))) return false;
  if (rows.length < 1) return false;
  for (const row of rows) {
    if (!row.name || !String(row.name).trim()) return false;
    // Explicit decimal grammar: reject hex/binary/octal/exponent
    // and other Number() coercions (F2).
    const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
    if (!DECIMAL.test(String(row.latitude).trim())) return false;
    if (!DECIMAL.test(String(row.longitude).trim())) return false;
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    if (
      row.latitude === undefined ||
      String(row.latitude).trim() === '' ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90
    ) {
      return false;
    }
    if (
      row.longitude === undefined ||
      String(row.longitude).trim() === '' ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180
    ) {
      return false;
    }
  }
  return true;
}

async function parseCsv(filePath, createReadStream, limits = LIMITS) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    totalBytes += buf.length;
    if (totalBytes > limits.maxFileBytes) {
      throw new UploadLimitError('file too large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim() || !hasValidQuoting(text)) {
    throw new Error('malformed csv');
  }
  // Individual record size, respecting quoted newlines.
  {
    let inQuotes = false;
    let recordStart = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"') {
        if (inQuotes && text[i + 1] === '"') i += 1;
        else inQuotes = !inQuotes;
      } else if (ch === '\n' && !inQuotes) {
        // Exclude the record terminator: LF, or CRLF's CR as well.
        const recordEnd = i > recordStart && text[i - 1] === '\r' ? i - 1 : i;
        if (Buffer.byteLength(text.slice(recordStart, recordEnd)) > limits.maxRecordBytes) {
          throw new UploadLimitError('record too large');
        }
        recordStart = i + 1;
      }
    }
    const finalRecord = text.slice(recordStart).replace(/\r$/, '');
    if (Buffer.byteLength(finalRecord) > limits.maxRecordBytes) {
      throw new UploadLimitError('record too large');
    }
  }
  const { Readable } = require('stream');
  return new Promise((resolve, reject) => {
    const rows = [];
    let headers = null;
    const parser = csv({ strict: true });
    parser.on('error', reject);
    parser.on('headers', (h) => {
      headers = h;
    });
    parser.on('data', (row) => {
      rows.push(row);
      if (rows.length > limits.maxRows) {
        parser.destroy(new UploadLimitError('too many rows'));
      }
    });
    parser.on('end', () => {
      if (!validateRows(headers, rows)) {
        reject(new Error('invalid csv content'));
        return;
      }
      resolve(rows);
    });
    Readable.from([text]).pipe(parser);
  });
}

function createUploadHandler(deps = {}) {
  const db = deps.pool || pool;
  const createReadStream = deps.createReadStream || fs.createReadStream;
  const unlink = deps.unlink || ((p) => fs.promises.unlink(p));

  return async function uploadHandler(req, res) {
    if (!req.file || !req.file.path) {
      sendError(res, 400, 'UPLOAD_MISSING_FILE', 'A CSV file is required.');
      return;
    }
    const filePath = req.file.path;
    let client = null;
    let released = false;
    const releaseOnce = (discard) => {
      if (client && !released) {
        released = true;
        // Passing an error discards the client instead of returning
        // a possibly broken connection to the pool.
        client.release(discard ? new Error('discard client') : undefined);
      }
    };

    try {
      let rows;
      try {
        rows = await parseCsv(filePath, createReadStream, deps.limits || LIMITS);
      } catch (err) {
        if (err instanceof UploadLimitError) {
          console.error('CSV upload exceeded size limits');
          sendError(res, 413, 'UPLOAD_TOO_LARGE', 'The uploaded file exceeds the import limits.');
        } else {
          console.error('CSV upload parse failed');
          sendError(res, 400, 'UPLOAD_PARSE_FAILED', 'The uploaded file could not be read as CSV.');
        }
        return;
      }

      try {
        client = await db.connect();
      } catch (err) {
        console.error('CSV upload database connection failed');
        sendError(
          res,
          503,
          'UPLOAD_DB_UNAVAILABLE',
          'The database is unavailable. Try again later.'
        );
        return;
      }

      let stage = 'begin';
      try {
        await client.query('BEGIN');
        stage = 'insert';
        for (const row of rows) {
          await client.query(
            'INSERT INTO testtable (name, description, latitude, longitude) VALUES ($1, $2, $3, $4)',
            [row.name, row.description, row.latitude, row.longitude]
          );
        }
        stage = 'commit';
        await client.query('COMMIT');
      } catch (err) {
        console.error(`CSV upload transaction failed during ${stage}`);
        if (stage === 'commit') {
          // A failed COMMIT may or may not have applied; never claim
          // the data was rolled back.
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            console.error('CSV upload rollback after failed commit also failed');
          }
          releaseOnce(true);
          sendError(
            res,
            500,
            'UPLOAD_COMMIT_UNCERTAIN',
            'The upload outcome is uncertain. Verify the data before retrying.'
          );
          return;
        }
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          console.error('CSV upload rollback failed');
          releaseOnce(true);
          sendError(
            res,
            500,
            'UPLOAD_ROLLBACK_FAILED',
            'The upload failed and could not be rolled back cleanly. Verify the data before retrying.'
          );
          return;
        }
        releaseOnce(false);
        sendError(
          res,
          500,
          'UPLOAD_TRANSACTION_FAILED',
          'The upload failed and no data was saved.'
        );
        return;
      }

      releaseOnce(false);
      if (!res.headersSent) {
        res.send('File uploaded and data inserted successfully');
      }
    } finally {
      try {
        await unlink(filePath);
      } catch (err) {
        // Cleanup failure must not change an already-decided outcome.
        console.error('CSV upload temporary file cleanup failed');
      }
    }
  };
}

function createRouter(deps = {}) {
  const router = express.Router();
  const handler = createUploadHandler(deps);
  // Auth runs before multer so unauthenticated uploads never touch the disk
  router.post('/', rejectUnauthenticated, requireAdmin, (req, res) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (req.file && req.file.path) {
          fs.promises.unlink(req.file.path).catch(() => {});
        }
        if (err.code === 'LIMIT_FILE_SIZE') {
          sendError(res, 413, 'UPLOAD_TOO_LARGE', 'The uploaded file exceeds the import limits.');
        } else {
          sendError(res, 400, 'UPLOAD_INVALID', 'The upload could not be processed.');
        }
        return;
      }
      handler(req, res).catch(() => {
        sendError(res, 500, 'UPLOAD_FAILED', 'The upload failed.');
      });
    });
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
module.exports.createUploadHandler = createUploadHandler;
module.exports.LIMITS = LIMITS;
