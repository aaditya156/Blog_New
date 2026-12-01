const INSECURE_PLACEHOLDERS = new Set([
  "supersecretjwtkey123",
  "your_jwt_super_secret_key_123",
  "your_super_secret_jwt_key",
  "replace_with_strong_random_jwt_secret",
]);

const LOCAL_DEV_JWT_FALLBACK = "dev_local_blog_platform_jwt_secret_fallback_only";

/**
 * Resolves the JWT signing/verification secret consistently across services.
 * Fails hard in production if JWT_SECRET is missing or uses a known placeholder.
 */
export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  const isProd = process.env.NODE_ENV === "production";

  if (configured && configured.length > 0) {
    if (isProd && (INSECURE_PLACEHOLDERS.has(configured) || configured.length < 16)) {
      throw new Error(
        "[Security] JWT_SECRET in production must be a strong, externally configured secret (>= 16 chars)."
      );
    }
    return configured;
  }

  if (isProd) {
    throw new Error(
      "[Security] JWT_SECRET environment variable is required in production."
    );
  }

  return LOCAL_DEV_JWT_FALLBACK;
}

/**
 * Validates required environment variables at service startup.
 */
export function validateStartupEnv(serviceName: string): void {
  getJwtSecret();

  if (process.env.NODE_ENV === "production") {
    if (!process.env.MONGO_URI?.trim()) {
      throw new Error(`[${serviceName}] MONGO_URI environment variable is required in production.`);
    }
    if (!process.env.RABBITMQ_URL?.trim()) {
      throw new Error(`[${serviceName}] RABBITMQ_URL environment variable is required in production.`);
    }
  }
}
