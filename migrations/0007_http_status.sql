-- The HTTP status that a request of an API connection got, kept with the
-- decision record. The result itself is sealed, large, and kept for a day;
-- the status is what history shows after that, without opening results.

ALTER TABLE calls ADD COLUMN http_status integer CHECK (http_status BETWEEN 100 AND 599);
