-- Add the Theme Parks trip category.
-- The frontend keys icons and backgrounds on category_id, and expects
-- Theme Parks at 11 (see getCategoryBackground in App.jsx), so the id is
-- set explicitly. Safe to re-run: skips the insert if a Theme Parks row
-- already exists. If id 11 is taken by another category this fails on the
-- primary key instead of silently mislabeling trips.
INSERT INTO trip_categories (category_id, category_name)
SELECT 11, 'Theme Parks'
WHERE NOT EXISTS (
  SELECT 1 FROM trip_categories WHERE category_name ILIKE 'theme park%'
);

-- An explicit id does not advance the SERIAL sequence; resync it so the
-- next default insert does not collide with 11.
SELECT setval(
  pg_get_serial_sequence('trip_categories', 'category_id'),
  (SELECT MAX(category_id) FROM trip_categories)
);
