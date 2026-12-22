-- What a boost says is read from the boost now, so a notice of one taken back no longer says it.
UPDATE notifications SET data = '{}' WHERE type = 'boost';
