export interface Bindings {
  /** Cloudflare D1 — product data (documents, clients, signing, tracking, retention). */
  DB: D1Database;

  // ---------------------------------------------------------------------------
  // Legacy Revercue authentication (transition only — see docs/AUTH_MIGRATION.md)
  // ---------------------------------------------------------------------------
  ADMIN_USER: string;
  ADMIN_PASS: string;
  ADMIN_JWT_KEY: string;
  /** Legacy HS256 key for app-issued user tokens. Required for the transition. */
  USER_JWT_KEY: string;
  OTP_HASH_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  /** "false" disables legacy password/OTP token acceptance (AuthAction only). */
  ALLOW_LEGACY_AUTH?: string;

  // ---------------------------------------------------------------------------
  // AuthAction (OIDC / JWT access tokens)
  // ---------------------------------------------------------------------------
  /** Exact issuer from AuthAction's OIDC discovery document. */
  AUTHACTION_ISSUER?: string;
  /**
   * Exact API audience/identifier configured in AuthAction. This is not the
   * public API hostname and must not be changed just because the Worker is also
   * served from a custom domain.
   */
  AUTHACTION_AUDIENCE?: string;
  /** Optional explicit JWKS URL; otherwise derived from OIDC discovery. */
  AUTHACTION_JWKS_URL?: string;
  /** Optional explicit discovery URL; otherwise `${issuer}/.well-known/openid-configuration`. */
  AUTHACTION_DISCOVERY_URL?: string;
  /** AuthAction frontend client id, used only to reject ID tokens. */
  AUTHACTION_CLIENT_ID?: string;

  // ---------------------------------------------------------------------------
  // AuthAction Management API (M2M) — server-side only. Never exposed to the
  // browser. Used by the admin identity directory synchronization.
  // ---------------------------------------------------------------------------
  AUTHACTION_M2M_CLIENT_ID?: string;
  AUTHACTION_M2M_CLIENT_SECRET?: string;
  /** Defaults to AUTHACTION_ISSUER when unset. */
  AUTHACTION_M2M_AUDIENCE?: string;
  /** Comma separated allowlist of accepted JWT algorithms. Default: RS256. */
  AUTHACTION_REQUIRED_ALGS?: string;
  /** Claim holding the email address. Default: email. */
  AUTHACTION_EMAIL_CLAIM?: string;
  /** Claim holding the verified-email flag. Default: email_verified. */
  AUTHACTION_VERIFIED_CLAIM?: string;

  // ---------------------------------------------------------------------------
  // Turso (auth, users, notifications, admin, marketing)
  // ---------------------------------------------------------------------------
  TURSO_URL: string;
  TURSO_TOKEN: string;

  // ---------------------------------------------------------------------------
  // Backblaze B2 (files, signatures, PDFs)
  // ---------------------------------------------------------------------------
  B2_KEY_ID: string;
  B2_APP_KEY: string;
  B2_BUCKET_NAME: string;
  B2_S3_ENDPOINT: string;

  // ---------------------------------------------------------------------------
  // Email providers (primary Cooper, fallback OpenMail). FormSubmit is retired.
  // ---------------------------------------------------------------------------
  COOPER_API_KEY?: string;
  COOPER_INBOX_ID?: string;
  OPENMAIL_API_KEY?: string;
  OPENMAIL_INBOX_ID?: string;
  /** From address shown to recipients, e.g. "Revercue <revercue@cooperemail.com>". */
  EMAIL_FROM?: string;
  /** Administrator inbox for contact/beta/operational alerts. */
  ADMIN_NOTIFICATION_EMAIL?: string;

  // ---------------------------------------------------------------------------
  // Application configuration
  // ---------------------------------------------------------------------------
  FRONTEND_ORIGIN: string;
  /** Canonical public API base URL (https://api.revercue.co.uk). */
  API_BASE_URL?: string;
  /** Public app origin used for links in emails. Falls back to FRONTEND_ORIGIN. */
  APP_URL?: string;
  /** Comma separated additional allowed CORS origins (optional). */
  ALLOWED_ORIGINS?: string;
  /**
   * Secret used to sign short-lived document download links (HMAC-SHA256).
   * Falls back to USER_JWT_KEY during the transition, which is logged as a
   * configuration warning.
   */
  SIGNING_LINK_SECRET?: string;
  /** Comma separated document types eligible for automatic deletion. */
  RETENTION_AUTO_DELETE_TYPES?: string;
  /** Days before expiry that the warning is sent. Default: 10. */
  RETENTION_WARNING_DAYS?: string;
  /** Max delivery attempts before a retention job is parked for review. Default: 5. */
  RETENTION_MAX_DELIVERY_ATTEMPTS?: string;
  /** Max lifetime of an SSE connection in seconds. Default: 300. */
  SSE_MAX_SECONDS?: string;
  /** SSE polling interval in milliseconds. Default: 5000. */
  SSE_POLL_MS?: string;
  /** Seconds between SSE keepalive comments. Default: 15. */
  SSE_KEEPALIVE_SECONDS?: string;
  /** Hard cap for uploaded files in bytes. Default: 10 MiB. */
  MAX_UPLOAD_BYTES?: string;
  /** "production" enables stricter behaviour (legacy auth off by default). */
  ENVIRONMENT?: string;

  // ---------------------------------------------------------------------------
  // Z.AI GLM-4.7-Flash (server-side only)
  // ---------------------------------------------------------------------------
  /** Z.AI API key. Secret: `wrangler secret put ZAI_API_KEY`. Never sent to a browser. */
  ZAI_API_KEY?: string;
  /** Optional override, restricted to the official api.z.ai origin in the client. */
  ZAI_BASE_URL?: string;
  /** Per-attempt timeout for one GLM request, in milliseconds. */
  ZAI_TIMEOUT_MS?: string;
  /** Sequential retries for a 429/5xx inside the same queue slot. */
  ZAI_MAX_RETRIES?: string;
  /** The single durable queue that serialises every GLM request. */
  AI_QUEUE?: DurableObjectNamespace;
  /** Maximum requests allowed to wait behind the one in flight. */
  AI_QUEUE_MAX_WAITING?: string;
  /** Maximum waiting/processing requests one user may hold. */
  AI_QUEUE_MAX_PENDING_PER_USER?: string;
  /** Hard limit for one queued GLM request. */
  AI_JOB_TIMEOUT_MS?: string;
  /** How long a finished job's result stays available to poll. */
  AI_QUEUE_RETENTION_MS?: string;

  // ---------------------------------------------------------------------------
  // Public proposal demo (Hugging Face Space)
  // ---------------------------------------------------------------------------
  /** NaraRouter key. Historical name; the value is a NaraRouter key. Secret. */
  OPENROUTER_API_KEY?: string;
  /** NaraRouter OpenAI-compatible base URL. */
  BYNARA_API_ENDPOINT?: string;
  /** Model used by the public demo only. Defaults to deepseek-v4-flash. */
  DEMO_AI_MODEL?: string;
  /** Workers AI model used only when no NaraRouter key is configured. */
  DEMO_WORKERS_AI_MODEL?: string;
  /** Workers AI binding. The demo's keyless provider. */
  AI?: Ai;
  /** Comma separated additional CORS origins for the public demo. */
  DEMO_ALLOWED_ORIGINS?: string;
  DEMO_GENERATIONS_PER_HOUR?: string;
  DEMO_EDITS_PER_HOUR?: string;
  DEMO_MAX_BODY_BYTES?: string;
}

/** Authenticated request context set by the shared auth middleware. */
export interface AuthContext {
  userId: string;
  email: string;
  plan: string;
  role: 'user' | 'admin';
  /** Which credential proved the identity. */
  via: 'authaction' | 'legacy';
  subject?: string;
  sessionId?: string;
}

export type AppEnvironment = { Bindings: Bindings; Variables: { auth: AuthContext } };
