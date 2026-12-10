const express = require('express');

const { rejectUnauthenticated } = require('../modules/authentication-middleware');
const { logDbError } = require('../modules/db-errors');
const pool = require('../modules/pool');
const { checkTripAccess, requireTripOwner } = require('../modules/trip-access');

const router = express.Router();

// Trip ids in these routes are digits only, so paths like the removed
// POST /add don't match /:tripId and fall through to a 404.
const TRIP = '/:tripId(\\d+)';

const MAX_INT4 = 2147483647;
const SEARCH_MIN_LENGTH = 3;
const SEARCH_MAX_LENGTH = 50;

const USER_BY_ID_SQL = `SELECT "id", "username" FROM "user" WHERE "id" = $1;`;

// The owner is excluded here and again below, so an old row that lists the
// owner as a collaborator of their own trip never shows them twice.
const LIST_COLLABORATORS_SQL = `
  SELECT DISTINCT u."id", u."username"
  FROM "collaborators" c
  JOIN "user" u ON u."id" = c."user_id"
  WHERE c."trip_id" = $1 AND c."user_id" <> $2
  ORDER BY u."username";
`;

// $1 is the escaped ILIKE pattern, $2 the owner id, $3 the trip id.
const SEARCH_USERS_SQL = `
  SELECT u."id", u."username"
  FROM "user" u
  WHERE u."username" ILIKE $1 ESCAPE '\\'
    AND u."id" <> $2
    AND NOT EXISTS (
      SELECT 1 FROM "collaborators" c
      WHERE c."trip_id" = $3 AND c."user_id" = u."id"
    )
  ORDER BY u."username"
  LIMIT 10;
`;

const MEMBERSHIP_EXISTS_SQL = `
  SELECT 1 FROM "collaborators" WHERE "trip_id" = $1 AND "user_id" = $2;
`;

const INSERT_COLLABORATOR_SQL = `
  INSERT INTO "collaborators" ("trip_id", "user_id") VALUES ($1, $2);
`;

const DELETE_COLLABORATOR_SQL = `
  DELETE FROM "collaborators" WHERE "trip_id" = $1 AND "user_id" = $2;
`;

// Accepts a positive integer (number or digit string) that fits a Postgres int.
const parseUserId = (value) => {
  let id = null;
  if (typeof value === 'number') {
    id = value;
  } else if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    id = Number(value);
  }
  return Number.isSafeInteger(id) && id > 0 && id <= MAX_INT4 ? id : null;
};

// Makes user input match literally under ILIKE ... ESCAPE '\'. The escape
// character itself is escaped first, then the % and _ wildcards.
const escapeLikePattern = (value) => {
  const escapedBackslashes = value.replace(/\\/g, '\\\\');
  return escapedBackslashes.replace(/%/g, '\\%').replace(/_/g, '\\_');
};

const toUser = (row) => ({ id: row.id, username: row.username });

const serverError = (res, label, err) => {
  logDbError(`Error ${label}`, err);
  res.status(500).json({ success: false, message: 'Internal server error' });
};

// List the owner and collaborators of a trip. Open to any trip member.
router.get(TRIP, rejectUnauthenticated, checkTripAccess, async (req, res) => {
  const tripId = req.trip.trip_id;
  const ownerId = req.trip.user_id;

  try {
    const ownerResult = await pool.query(USER_BY_ID_SQL, [ownerId]);
    const ownerRow = ownerResult.rows[0];
    const collaboratorsResult = await pool.query(LIST_COLLABORATORS_SQL, [tripId, ownerId]);

    const seen = new Set();
    const collaborators = [];
    for (const row of collaboratorsResult.rows) {
      if (row.id !== ownerId && !seen.has(row.id)) {
        seen.add(row.id);
        collaborators.push(toUser(row));
      }
    }

    res.status(200).json({
      owner: { id: ownerId, username: ownerRow ? ownerRow.username : null },
      collaborators,
      isOwner: ownerId === req.user.id,
    });
  } catch (err) {
    serverError(res, 'retrieving collaborators', err);
  }
});

// Search users who can be added to the trip. Owner only.
router.get(
  `${TRIP}/search`,
  rejectUnauthenticated,
  checkTripAccess,
  requireTripOwner,
  async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < SEARCH_MIN_LENGTH || q.length > SEARCH_MAX_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Search must be ${SEARCH_MIN_LENGTH} to ${SEARCH_MAX_LENGTH} characters`,
      });
    }

    const params = [`%${escapeLikePattern(q)}%`, req.trip.user_id, req.trip.trip_id];

    try {
      const result = await pool.query(SEARCH_USERS_SQL, params);
      res.status(200).json(result.rows.map(toUser));
    } catch (err) {
      serverError(res, 'searching users', err);
    }
  }
);

// Add a collaborator. Owner only.
router.post(TRIP, rejectUnauthenticated, checkTripAccess, requireTripOwner, async (req, res) => {
  const userId = parseUserId(req.body ? req.body.userId : undefined);
  if (!userId) {
    return res.status(400).json({ success: false, message: 'A valid user ID is required' });
  }
  if (userId === req.trip.user_id) {
    return res.status(400).json({
      success: false,
      message: 'The trip owner cannot be added as a collaborator',
    });
  }

  const tripId = req.trip.trip_id;

  try {
    const userResult = await pool.query(USER_BY_ID_SQL, [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const existing = await pool.query(MEMBERSHIP_EXISTS_SQL, [tripId, userId]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'User is already a collaborator' });
    }

    await pool.query(INSERT_COLLABORATOR_SQL, [tripId, userId]);
    res.status(201).json(toUser(userResult.rows[0]));
  } catch (err) {
    // A concurrent add can pass the check above and then hit the unique index.
    if (err && err.code === '23505') {
      return res.status(409).json({ success: false, message: 'User is already a collaborator' });
    }
    serverError(res, 'adding collaborator', err);
  }
});

// Remove a collaborator. Owner only.
router.delete(
  `${TRIP}/:userId`,
  rejectUnauthenticated,
  checkTripAccess,
  requireTripOwner,
  async (req, res) => {
    const userId = parseUserId(req.params.userId);
    if (!userId) {
      return res.status(400).json({ success: false, message: 'A valid user ID is required' });
    }
    if (userId === req.trip.user_id) {
      return res.status(400).json({ success: false, message: 'The owner cannot be removed' });
    }

    try {
      const result = await pool.query(DELETE_COLLABORATOR_SQL, [req.trip.trip_id, userId]);
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, message: 'Collaborator not found' });
      }
      res.status(200).json({ success: true, message: 'Collaborator removed successfully' });
    } catch (err) {
      serverError(res, 'removing collaborator', err);
    }
  }
);

// End unmatched API requests here before the production SPA catch-all.
router.use((_req, res) => res.sendStatus(404));

module.exports = router;
