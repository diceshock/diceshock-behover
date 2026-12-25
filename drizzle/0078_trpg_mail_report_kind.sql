-- 0078: allow player report submissions in trpg_mail without losing existing
-- rows, the request-id uniqueness constraint, or the created_at index.

CREATE TABLE trpg_mail_new (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id),
  kind TEXT NOT NULL CHECK(kind IN ('suggestion','wish','report')), message TEXT NOT NULL,
  reply TEXT, replied_by TEXT REFERENCES user(id), created_at INTEGER NOT NULL,
  replied_at INTEGER, request_id TEXT NOT NULL, UNIQUE(user_id,request_id)
);

INSERT INTO trpg_mail_new(id,user_id,kind,message,reply,replied_by,created_at,replied_at,request_id)
SELECT id,user_id,kind,message,reply,replied_by,created_at,replied_at,request_id FROM trpg_mail;

DROP TABLE trpg_mail;
ALTER TABLE trpg_mail_new RENAME TO trpg_mail;
CREATE INDEX trpg_mail_created ON trpg_mail(created_at,id);
