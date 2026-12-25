-- L4 looks back 100 days instead of 50 (design §6.6), and user_days had kept no more than 55. The
-- days before those come back from what else tells of them: visits to the site, and what came from
-- the groups or through a bot. How much was read then is known only as a whole, and goes on the
-- last of them.
INSERT INTO user_days (user_id, day, posts_read, read_seconds)
SELECT been.user_id, been.day,
  CASE WHEN been.last THEN greatest(users.posts_read - coalesce(kept.posts_read, 0), 0) ELSE 0 END,
  CASE WHEN been.last THEN greatest(users.read_seconds - coalesce(kept.read_seconds, 0), 0) ELSE 0 END
FROM (
  SELECT user_id, day, day = max(day) OVER (PARTITION BY user_id) AS last
  FROM (
    SELECT user_id, day FROM active_days WHERE site
    UNION
    SELECT author_id, (created_at AT TIME ZONE 'Asia/Shanghai')::date
    FROM posts WHERE via IN ('qq', 'bot')
    UNION
    SELECT user_id, (created_at AT TIME ZONE 'Asia/Shanghai')::date
    FROM reactions WHERE via IN ('qq', 'bot')
    UNION
    SELECT user_id, (created_at AT TIME ZONE 'Asia/Shanghai')::date
    FROM boosts WHERE via IN ('qq', 'bot')
  ) known (user_id, day)
  WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - 105
    AND day <= (now() AT TIME ZONE 'Asia/Shanghai')::date - 55
    AND NOT EXISTS (
      SELECT 1 FROM user_days there WHERE there.user_id = known.user_id AND there.day = known.day)
) been
JOIN users ON users.id = been.user_id
LEFT JOIN (
  SELECT user_id, sum(posts_read) AS posts_read, sum(read_seconds) AS read_seconds
  FROM user_days GROUP BY user_id
) kept ON kept.user_id = users.id;
