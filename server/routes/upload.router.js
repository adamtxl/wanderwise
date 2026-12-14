const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const pool = require('../modules/pool');
const { rejectUnauthenticated, requireAdmin } = require('../modules/authentication-middleware');

const upload = multer({ dest: 'uploads/' });

const REQUIRED_COLUMNS = ['name', 'description', 'latitude', 'longitude'];

// WP-03E.1: success is sent only after COMMIT succeeds. Errors use
// the proposed WP-03B contract shape { code, message } with generic
// messages; database errors, SQL, uploaded data and filesystem
// paths never reach the client.
function sendError(res, status, code, message) {
  if (res.headersSent) return;
  res.status(status).json({ code, message });
}

function parseCsv(filePath, createReadStream) {
  return new Promise((resolve, reject) => {
    const rows = [];
    let headers = null;
    const source = createReadStream(filePath);
    const parser = csv();
    source.on('error', reject);
    parser.on('error', reject);
    parser.on('headers', (h) => {
      headers = h;
    });
    parser.on('data', (row) => rows.push(row));
    parser.on('end', () => {
      if (!headers || REQUIRED_COLUMNS.some((c) => !headers.includes(c))) {
        reject(new Error('missing required columns'));
        return;
      }
      resolve(rows);
    });
    source.pipe(parser);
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
        rows = await parseCsv(filePath, createReadStream);
      } catch (err) {
        console.error('CSV upload parse failed');
        sendError(res, 400, 'UPLOAD_PARSE_FAILED', 'The uploaded file could not be read as CSV.');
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
        sendError(res, 400, 'UPLOAD_INVALID', 'The upload could not be processed.');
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
