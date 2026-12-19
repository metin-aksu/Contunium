export interface RedactionResult {
  text: string;
  /** Number of values masked. */
  count: number;
  /** Masked values per rule name. */
  byRule: Record<string, number>;
}

interface Rule {
  name: string;
  pattern: RegExp;
  /** Builds the replacement; the default masks the whole match. */
  replace?: (match: string, ...groups: string[]) => string;
}

const mask = (name: string) => `[REDACTED:${name}]`;

/** A key name that ends in a secret word: DB_PASSWORD, apiKey, x-auth-token. */
const SECRET_NAME =
  "(?<![A-Za-z0-9])([A-Za-z0-9_.-]*?(?:password|passwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key)[\"']?)";

// Order matters: specific token formats run before the generic
// `name = value` rule, so a known token is labelled by its real type.
const RULES: Rule[] = [
  {
    name: "private-key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  { name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g },
  { name: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai-key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { name: "stripe-key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: "slack-token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "npm-token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    // ~/.aws/credentials and `aws configure list` write `name = value` with spaces, which the
    // generic rule below leaves alone as code; these names are never anything but a secret.
    name: "aws-secret-key",
    pattern: /\b(aws_secret_access_key|aws_session_token)(\s*[:=]\s*)(["']?)[A-Za-z0-9/+=]{16,}\3/gi,
    replace: (_m, name = "", separator = "", quote = "") => `${name}${separator}${quote}${mask("aws-secret-key")}${quote}`,
  },
  {
    name: "url-password",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)(@)/gi,
    replace: (_m, before = "", _secret, at = "") => `${before}${mask("url-password")}${at}`,
  },
  {
    name: "bearer",
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
    replace: (_m, prefix = "") => `${prefix}${mask("bearer")}`,
  },
  {
    // apiKey = "value", "password": "value". The name has to END with the
    // secret word, so `max_tokens` or `tokenizer` never match.
    name: "assignment",
    pattern: new RegExp(`${SECRET_NAME}(\\s*[:=]\\s*)(["'])(?![$<{[]|\\[REDACTED)([^\\s"'\`]{8,})\\3`, "gi"),
    replace: (_m, name = "", separator = "", quote = "") => `${name}${separator}${quote}${mask("assignment")}${quote}`,
  },
  {
    // Unquoted values only in env and header form: TOKEN=value, api-key: value.
    // Code such as `const token = getToken()` has spaces around "=" and is left alone.
    name: "assignment",
    pattern: new RegExp(`${SECRET_NAME}(=|:[ \\t]*)(?![$<{["']|\\[REDACTED)([^\\s"'\`,;()&]{8,})(?=[\\s"'\`,;)&]|$)`, "gim"),
    replace: (_m, name = "", separator = "") => `${name}${separator}${mask("assignment")}`,
  },
];

/** Masks credentials before text is stored. Pure; never throws on input. */
export function redactSecrets(input: string): RedactionResult {
  let text = input;
  let count = 0;
  const byRule: Record<string, number> = {};
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      count++;
      byRule[rule.name] = (byRule[rule.name] ?? 0) + 1;
      if (!rule.replace) return mask(rule.name);
      // replace() passes the capture groups, then the match offset (a number).
      const end = rest.findIndex((value) => typeof value === "number");
      const groups = rest.slice(0, end).map((value) => (typeof value === "string" ? value : ""));
      return rule.replace(match, ...groups);
    });
  }
  return { text, count, byRule };
}
