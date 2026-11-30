-- Queue sessions that the previous submission flow published without review.
-- Keep sessions with active registrations visible to avoid hiding booked seats.
UPDATE trpg_sessions
SET status = 'pending', updated_at = unixepoch('now') * 1000
WHERE status = 'published'
  AND changed_by IS NULL
  AND revision = 1
  AND NOT EXISTS (
    SELECT 1 FROM trpg_registrations r
    WHERE r.session_id = trpg_sessions.id
      AND r.status IN ('interested', 'pending', 'confirmed')
  );
