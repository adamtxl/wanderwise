const express = require('express');
const pool = require('../modules/pool');
const router = express.Router();
const { rejectUnauthenticated } = require('../modules/authentication-middleware');
const { requireItineraryAccess } = require('../modules/trip-access');
const { linkMapItem } = require('../modules/map-link');

// Create a link (idempotent, WP-02G.2A F7; bare-row shape preserved)
router.post(
  '/',
  rejectUnauthenticated,
  requireItineraryAccess((req) => req.body.itinerary_id),
  async (req, res) => {
    try {
      const result = await linkMapItem(pool, req.body.itinerary_id, req.body.map_item_id);
      if (!result) {
        return res.status(409).json({ error: 'Link conflict, please retry' });
      }
      return res.status(result.created ? 201 : 200).json(result.row);
    } catch (error) {
      console.error('Error in POST /itinerary_map_items');
      return res.status(500).json({ error: 'Failed to create map item' });
    }
  }
);

// Get all map items for a specific itinerary
router.get(
  '/:itinerary_id',
  rejectUnauthenticated,
  requireItineraryAccess((req) => req.params.itinerary_id),
  async (req, res) => {
    const query = `
        SELECT * FROM itinerary_map_items
        WHERE itinerary_id = $1;
    `;

    try {
      const result = await pool.query(query, [req.params.itinerary_id]);
      res.status(200).json(result.rows);
    } catch (error) {
      console.error('Error in GET /itinerary_map_items:', error);
      res.status(500).json({ error: 'Failed to get map items' });
    }
  }
);

// WP-02G.2A: PUT/DELETE /:id retired. They filtered on a
// nonexistent id column (composite PK is itinerary_id +
// map_item_id) and always failed. Caller inventory: no frontend
// caller remains; unlinking uses
// DELETE /api/itinerary/:itinerary_id/map-items/:map_item_id.

module.exports = router;
