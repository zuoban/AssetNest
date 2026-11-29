-- Collect rowids in one FTS scan so the migrator can rebuild without scanning per listing.
DELETE FROM search_fts
WHERE rowid IN (
  SELECT f.rowid
  FROM search_fts f
  JOIN listings l ON l.id = f.entity_id
  WHERE f.entity_type = 'listing' AND l.deleted_at IS NULL
);
