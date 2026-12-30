/** The value .env.example ships with, so anyone can read it on GitHub. */
const PLACEHOLDER = 'change-me-please';
/** `openssl rand -hex 32` prints 64; half of that is still far beyond guessing. */
const MIN_LENGTH = 32;

/**
 * Fail closed in production: ADMIN_TOKEN is the only thing between the internet
 * and deleting corals, managing rooms or wiping the tree, and with no token at
 * all the tree reset and delete routes are open to anyone. An empty,
 * placeholder or short token under `NODE_ENV=production` refuses to start.
 * The message never repeats the token, because it ends up in logs.
 */
export function assertProductionAdminTokenSafe(token: string, nodeEnv: string | undefined): void {
  if (nodeEnv !== 'production') return;
  const trimmed = token.trim();
  const reason = trimmed === ''
    ? 'it is empty'
    : trimmed === PLACEHOLDER
      ? 'it is still the .env.example placeholder'
      : trimmed.length < MIN_LENGTH
        ? `it has ${trimmed.length} characters`
        : null;
  if (reason === null) return;
  throw new Error(
    `ADMIN_TOKEN must be a secret of at least ${MIN_LENGTH} characters in production (${reason}). ` +
      `Generate one with: openssl rand -hex 32`,
  );
}
