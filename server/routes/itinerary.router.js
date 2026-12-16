const express = require('express');
const pool = require('../modules/pool');
const router = express.Router();
const { rejectUnauthenticated } = require('../modules/authentication-middleware');
const {
  accessibleTripIds,
  requireTripAccess,
  requireItineraryAccess,
} = require('../modules/trip-access');
const { linkMapItem } = require('../modules/map-link');

// retrieving itineraries
router.get('/:trip_id/itineraries', rejectUnauthenticated, (req, res) => {
  const tripId = req.params.trip_id;
  const userId = req.user.id;

  const query = `
        SELECT i.*
        FROM "itinerary" i
        JOIN "trips" t ON i.trip_id = t.trip_id
        LEFT JOIN "collaborators" c ON t.trip_id = c.trip_id
        WHERE i.trip_id = $1 AND (t.user_id = $2 OR c.user_id = $2)
        ORDER BY i.day AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago';
    `;

  pool
    .query(query, [tripId, userId])
    .then((result) => {
      res.status(200).json({
        success: true,
        data: result.rows,
        message: 'Itineraries retrieved successfully',
      });
    })
    .catch((err) => {
      console.error('Error retrieving itineraries:', err);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    });
});

// creating itinerary
router.post(
  '/:trip_id/itineraries',
  rejectUnauthenticated,
  requireTripAccess((req) => req.params.trip_id),
  (req, res) => {
    const tripId = req.params.trip_id;
    const { day, activity, location, notes, longitude, latitude, created_at } = req.body;

    const query = `
        INSERT INTO "itinerary" ("trip_id", "day", "activity", "location", "notes", "longitude", "latitude", "created_at")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *;
    `;

    pool
      .query(query, [tripId, day, activity, location, notes, longitude, latitude, created_at])
      .then((result) => {
        res.status(201).json({
          success: true,
          data: result.rows[0],
          message: 'Itinerary created successfully',
        });
      })
      .catch((err) => {
        console.error('Error creating itinerary:', err);
        res.status(500).json({
          success: false,
          message: 'Internal server error',
        });
      });
  }
);

// updating itinerary
router.put('/:id', rejectUnauthenticated, (req, res) => {
  const itineraryId = req.params.id;
  const { day, activity, location, notes, latitude, longitude } = req.body;
  const userId = req.user.id;

  // Coordinates are optional: omit both to keep the current pin. If either is
  // sent, both must be valid so a pin can't end up half-moved.
  const hasLat = latitude !== undefined && latitude !== null && latitude !== '';
  const hasLng = longitude !== undefined && longitude !== null && longitude !== '';
  let lat = null;
  let lng = null;
  if (hasLat || hasLng) {
    lat = Number(latitude);
    lng = Number(longitude);
    if (
      !hasLat ||
      !hasLng ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({
        success: false,
        message: 'latitude and longitude must both be valid coordinates',
      });
    }
  }

  const query = `
        UPDATE "itinerary"
        SET "day" = $1, "activity" = $2, "location" = $3, "notes" = $4,
            "latitude" = COALESCE($7, "latitude"), "longitude" = COALESCE($8, "longitude")
        WHERE "itinerary_id" = $5
        AND "trip_id" IN (
            SELECT "trip_id" FROM "trips" WHERE "user_id" = $6
            UNION
            SELECT "trip_id" FROM "collaborators" WHERE "user_id" = $6
        )
        RETURNING *;
    `;

  const values = [day, activity, location, notes, itineraryId, userId, lat, lng];

  pool
    .query(query, values)
    .then((result) => {
      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Itinerary not found or unauthorized',
        });
      }

      res.status(200).json({
        success: true,
        data: result.rows[0],
        message: 'Itinerary updated successfully',
      });
    })
    .catch((err) => {
      console.error('Error updating itinerary:', err);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    });
});

router.delete('/:itineraryId', rejectUnauthenticated, (req, res) => {
  const itineraryId = req.params.itineraryId;

  const queryText = `
    DELETE FROM itinerary
    WHERE itinerary_id = $1 AND trip_id IN (${accessibleTripIds('$2')})
    RETURNING *;`;
  pool
    .query(queryText, [itineraryId, req.user.id])
    .then((result) => {
      if (result.rowCount === 0) {
        return res.status(404).json({
          success: false,
          message: 'Itinerary not found',
        });
      }

      res.status(200).json({
        success: true,
        message: 'Itinerary deleted successfully',
        data: result.rows[0],
      });
    })
    .catch((err) => {
      console.error('Error deleting itinerary:', err);
      res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    });
});

// Link a map item to an itinerary (idempotent, WP-02G.2A F7)
router.post(
  '/:itinerary_id/map-items',
  rejectUnauthenticated,
  requireItineraryAccess((req) => req.params.itinerary_id),
  async (req, res) => {
    try {
      const result = await linkMapItem(pool, req.params.itinerary_id, req.body.map_item_id);
      if (!result) {
        return res.status(409).json({ success: false, message: 'Link conflict, please retry' });
      }
      return res.status(result.created ? 201 : 200).json({
        success: true,
        data: result.row,
        message: result.created
          ? 'Map item linked to itinerary successfully'
          : 'Map item already linked to itinerary',
      });
    } catch (err) {
      console.error('Error linking map item');
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }
);

// Unlink a map item from an itinerary
router.delete(
  '/:itinerary_id/map-items/:map_item_id',
  rejectUnauthenticated,
  requireItineraryAccess((req) => req.params.itinerary_id),
  (req, res) => {
    const itineraryId = req.params.itinerary_id;
    const mapItemId = req.params.map_item_id;

    const query = `
        DELETE FROM itinerary_map_items
        WHERE itinerary_id = $1 AND map_item_id = $2
        RETURNING *;
    `;

    pool
      .query(query, [itineraryId, mapItemId])
      .then((result) => {
        if (result.rowCount === 0) {
          return res.status(404).json({
            success: false,
            message: 'Link not found',
          });
        }
        res.status(200).json({
          success: true,
          message: 'Map item unlinked from itinerary successfully',
          data: result.rows[0],
        });
      })
      .catch((err) => {
        console.error('Error unlinking map item:', err);
        res.status(500).json({
          success: false,
          message: 'Internal server error',
        });
      });
  }
);

module.exports = router;
