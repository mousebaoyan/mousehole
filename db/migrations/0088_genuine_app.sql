-- Logins proven by the phone's own hardware to be in the app itself (design §6.8), and what was asked
-- for in them. Someone tapping through the app reads faster than in a browser, and no program does:
-- the rules let it go further (design §10.2).
ALTER TABLE sessions ADD COLUMN genuine boolean NOT NULL DEFAULT false;
ALTER TABLE access_log ADD COLUMN genuine boolean NOT NULL DEFAULT false;
