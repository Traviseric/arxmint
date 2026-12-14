-- Disposable CI database only. Prisma's merchant model predates the Supabase
-- checkout columns. Exercise the HTTP client against a real PostgREST service.
CREATE ROLE smoke_client NOLOGIN;
CREATE SCHEMA smoke;
CREATE TABLE smoke.merchant_pledges (
  id text PRIMARY KEY, business_name text, approved boolean, checkout_enabled boolean
);
INSERT INTO smoke.merchant_pledges VALUES ('test-merchant', 'Smoke fixture', true, true);
CREATE TABLE smoke.checkout_sessions (
  id text PRIMARY KEY, merchant_id text REFERENCES smoke.merchant_pledges,
  amount_sats integer NOT NULL, memo text, invoice text NOT NULL, r_hash text,
  status text NOT NULL, demo_mode boolean NOT NULL CHECK (demo_mode),
  expires_at timestamptz, privacy_level text, payment_rail text
);
GRANT USAGE ON SCHEMA smoke TO smoke_client;
GRANT SELECT ON smoke.merchant_pledges TO smoke_client;
GRANT INSERT ON smoke.checkout_sessions TO smoke_client;
