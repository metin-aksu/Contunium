import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/store/redact.ts";

// Fake credentials are assembled from pieces so secret scanners (GitHub push
// protection and the like) do not mistake the test fixtures for real keys.
const fake = (...parts: string[]) => parts.join("");

describe("redactSecrets", () => {
  const cases: Array<[string, string, string]> = [
    ["aws key", fake("id=AKIA", "IOSFODNN7EXAMPLE"), "aws-access-key"],
    ["aws secret key in a credentials file", fake("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"), "aws-secret-key"],
    ["aws session token", fake("AWS_SESSION_TOKEN: ", "IQoJb3JpZ2luX2VjEXAMPLEtoken"), "aws-secret-key"],
    ["github token", fake("token gh", "p_0123456789abcdefghijABCDEFGHIJ012345 used"), "github-token"],
    ["anthropic key", fake("key sk-", "ant-api03-abcdefghijklmnopqrstuvwx"), "anthropic-key"],
    ["openai key", fake("OPENAI sk-", "proj-abcdefghijklmnopqrstuvwxyz123"), "openai-key"],
    ["stripe key", fake("sk_", "live_abcdefghijklmnop1234"), "stripe-key"],
    ["slack token", fake("xo", "xb-1234567890-abcdefghij"), "slack-token"],
    ["jwt", fake("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"), "jwt"],
    ["url password", "postgres://admin:s3cr3tpass@db.local:5432/app", "url-password"],
    ["bearer", "Authorization: Bearer abcdefghijklmnop1234567890", "bearer"],
    ["env assignment", "DATABASE_PASSWORD=hunter2hunter2", "assignment"],
    ["json key", '"apiKey": "abcd1234efgh5678"', "assignment"],
  ];

  for (const [name, input, rule] of cases) {
    it(`masks ${name}`, () => {
      const result = redactSecrets(input);
      expect(result.count).toBeGreaterThan(0);
      expect(result.byRule[rule]).toBeGreaterThan(0);
      expect(result.text).toContain("[REDACTED:");
    });
  }

  it("masks a private key block whole", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----";
    expect(redactSecrets(`before\n${pem}\nafter`).text).toBe("before\n[REDACTED:private-key]\nafter");
  });

  it("masks the secret of an AWS credentials file and keeps the line", () => {
    const file = ["[default]", fake("aws_access_key_id = AKIA", "IOSFODNN7EXAMPLE"), fake("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"), "region = eu-west-1"].join("\n");
    expect(redactSecrets(file).text).toBe(
      ["[default]", "aws_access_key_id = [REDACTED:aws-access-key]", "aws_secret_access_key = [REDACTED:aws-secret-key]", "region = eu-west-1"].join("\n"),
    );
  });

  it("keeps the shape around masked values", () => {
    expect(redactSecrets("postgres://admin:s3cr3tpass@db.local/app").text).toBe(
      "postgres://admin:[REDACTED:url-password]@db.local/app",
    );
    expect(redactSecrets('"apiKey": "abcd1234efgh5678",').text).toBe('"apiKey": "[REDACTED:assignment]",');
  });

  it("leaves ordinary developer output alone", () => {
    const text = [
      "max_tokens: 4096",
      "tokenizer=porter",
      "PWD=/Users/dev/project",
      "Tests: 24 passed, 1 failed",
      "password: ${DB_PASSWORD}",
      "const token = getToken();",
      "src/auth/token.ts:12:5 - error TS2322",
    ].join("\n");
    const result = redactSecrets(text);
    expect(result.count).toBe(0);
    expect(result.text).toBe(text);
  });
});

describe("redactSecrets in code and URLs", () => {
  it("masks quoted literals in code but not expressions", () => {
    expect(redactSecrets('const apiKey = "abcd1234efgh5678";').text).toBe('const apiKey = "[REDACTED:assignment]";');
    expect(redactSecrets("const apiKey = config.apiKey;").count).toBe(0);
  });

  it("masks only the value of a query-string token", () => {
    expect(redactSecrets("GET /cb?token=abc123def456ghi&page=2").text).toBe("GET /cb?token=[REDACTED:assignment]&page=2");
  });

  it("masks header-style values", () => {
    expect(redactSecrets("x-api-key: abcdef1234567890").text).toBe("x-api-key: [REDACTED:assignment]");
  });
});
