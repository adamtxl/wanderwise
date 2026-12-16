// WP-02G.2A F7: consistent idempotent link creation.
// New link: { created: true, row }. Existing: { created: false,
// row } with valid data. Concurrent unlink between conflict and
// re-read retries a bounded number of times; exhaustion returns
// null so the caller responds 409, never success without data.
async function linkMapItem(pool, itineraryId, mapItemId, attempts = 3) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const inserted = await pool.query(
      `INSERT INTO itinerary_map_items (itinerary_id, map_item_id)
       VALUES ($1, $2)
       ON CONFLICT (itinerary_id, map_item_id) DO NOTHING
       RETURNING *`,
      [itineraryId, mapItemId]
    );
    if (inserted.rows.length === 1) {
      return { created: true, row: inserted.rows[0] };
    }
    const existing = await pool.query(
      'SELECT * FROM itinerary_map_items WHERE itinerary_id = $1 AND map_item_id = $2',
      [itineraryId, mapItemId]
    );
    if (existing.rows.length === 1) {
      return { created: false, row: existing.rows[0] };
    }
    // Concurrent unlink removed it; retry insertion.
  }
  return null;
}

module.exports = { linkMapItem };
