-- Supabase service-only credential storage. No plaintext login links or API
-- keys, and no import of credentials issued before owner verification.
CREATE TABLE IF NOT EXISTS public.arxmint_login_tokens (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  merchant_id text NOT NULL REFERENCES public.merchant_pledges(id) ON DELETE CASCADE,
  email text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS arxmint_login_expiry ON public.arxmint_login_tokens (expires_at);
CREATE TABLE IF NOT EXISTS public.arxmint_merchant_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  key_preview text NOT NULL CHECK (length(key_preview) <= 19),
  scope text NOT NULL CHECK (scope IN ('live', 'pub', 'test')),
  merchant_id text NOT NULL REFERENCES public.merchant_pledges(id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  expires_at bigint CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS arxmint_merchant_keys_owner ON public.arxmint_merchant_keys (merchant_id);
ALTER TABLE public.arxmint_login_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arxmint_merchant_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arxmint_login_tokens, public.arxmint_merchant_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.arxmint_login_tokens, public.arxmint_merchant_keys TO service_role;
NOTIFY pgrst, 'reload schema';
