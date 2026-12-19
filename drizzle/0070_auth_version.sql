-- Session revocation version. Role elevation increments user.auth_version;
-- Web JWT claims, miniapp session rows and QR-login JWTs must match it.
ALTER TABLE "user" ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
