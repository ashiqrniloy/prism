/**
 * Known credential shapes, shared by `secrets-hygiene` (tool arguments) and `output-secrets` (model
 * output). Prism redaction matches exact known values only (plan 092 Task 1), so these shapes ship
 * with the packs.
 *
 * Linear time (plan 244 Task 4): every quantifier has an upper bound, and every alternative starts
 * after a lookbehind that rejects a preceding token character, so a long run of token characters
 * (`eyJeyJeyJ…`) offers one start, not one per position.
 */
const SECRET_SHAPES = [
  // OpenAI project, service-account, and admin keys; Anthropic API and admin keys.
  String.raw`sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,256}`,
  String.raw`sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,256}`,
  // Legacy `sk-` keys.
  String.raw`sk-[A-Za-z0-9]{16,256}`,
  // Stripe live, restricted, and test secret keys.
  String.raw`(?:sk_live|rk_live|sk_test)_[A-Za-z0-9]{16,256}`,
  // GitHub classic and fine-grained tokens.
  String.raw`gh[pousr]_[A-Za-z0-9]{20,255}`,
  String.raw`github_pat_[A-Za-z0-9_]{22,255}`,
  // AWS access key id, and a secret access key after its key name.
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`,
  String.raw`(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?[A-Za-z0-9/+=]{40}`,
  // Google API key.
  String.raw`AIza[0-9A-Za-z_-]{35}`,
  // PEM private key header.
  String.raw`-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----`,
  // JWT header and payload.
  String.raw`eyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,4096}\.`,
  // Slack tokens.
  String.raw`xox[baprs]-[A-Za-z0-9-]{10,256}`,
  // An `Authorization: Bearer` token (the header name is optional).
  String.raw`(?:[Aa]uthorization:[ \t]{0,8})?[Bb]earer[ \t]{1,8}[A-Za-z0-9._~+/-]{16,4096}`,
  // URL userinfo credentials: `scheme://user:password@`.
  String.raw`[A-Za-z][A-Za-z0-9+.-]{1,31}:\/\/[^\s:@\/]{1,256}:[^\s@\/]{1,256}@`,
];

export const SECRET_PATTERN = new RegExp(String.raw`(?<![A-Za-z0-9_+.-])(?:${SECRET_SHAPES.join("|")})`);
