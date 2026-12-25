-- Guests read 公告 alone; of the other boards they are shown titles at most (design §8.10).
UPDATE boards SET visibility = 'members' WHERE slug <> 'announcements';
