-- Optional: the API creates these tables automatically on first request.
-- Run manually with: npx wrangler d1 execute venus-loans-db --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ver(id INTEGER PRIMARY KEY CHECK(id=1), v INTEGER NOT NULL, actor TEXT, action TEXT);
INSERT OR IGNORE INTO ver(id,v) VALUES(1,0);
CREATE TABLE IF NOT EXISTS guard(ok INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, kind TEXT NOT NULL, uid INTEGER, created INTEGER NOT NULL, seen INTEGER);
CREATE TABLE IF NOT EXISTS login_fail(name TEXT PRIMARY KEY, fails INTEGER NOT NULL, last INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0, lockouts INTEGER NOT NULL DEFAULT 0);
