-- How often someone's floors were read is their user_reads added up, and here the days those no
-- longer keep. Kept as a running total, each reading report wrote the authors' rows and then the
-- reader's own, and two people reading each other's floors at once waited for each other.
ALTER TABLE users RENAME COLUMN reads_received TO older_reads;
UPDATE users SET older_reads = older_reads - kept.reads
FROM (SELECT user_id, sum(reads)::integer AS reads FROM user_reads GROUP BY user_id) kept
WHERE users.id = kept.user_id;
