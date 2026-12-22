-- Deleting or hiding the newest floor used to leave the thread's last activity where it was: the
-- last poster's floor is gone, and the newest one left is older.
UPDATE threads SET last_post_at = last.created_at, last_poster_id = last.author_id
FROM (
  SELECT DISTINCT ON (thread_id) thread_id, created_at, author_id FROM posts
  WHERE status = 'visible' AND deleted_at IS NULL
  ORDER BY thread_id, created_at DESC, id DESC
) last
WHERE last.thread_id = threads.id AND last.created_at < threads.last_post_at
  AND EXISTS (
    SELECT 1 FROM posts gone
    WHERE gone.thread_id = threads.id AND gone.author_id = threads.last_poster_id
      AND (gone.deleted_at IS NOT NULL OR gone.status = 'hidden')
  );
