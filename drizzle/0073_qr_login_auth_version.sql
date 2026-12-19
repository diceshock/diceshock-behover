-- Bind a QR confirmation to the auth_version observed when the user confirmed.
-- Changing role/status after confirmation invalidates the pending login.
ALTER TABLE qr_login_sessions ADD COLUMN auth_version INTEGER;
