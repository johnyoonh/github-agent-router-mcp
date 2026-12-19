import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { OAuthResourceServerConfig } from "./config.js";

export interface AuthenticatedPrincipal {
  subject: string;
  scopes: string[];
  expiresAt: number;
}

export class OAuthAuthError extends Error {
  constructor(
    public readonly status: 401 | 403,
    public readonly oauthError: "invalid_token" | "insufficient_scope" | "forbidden",
    message: string,
  ) {
    super(message);
    this.name = "OAuthAuthError";
  }
}

export interface JwksDocument {
  keys: Array<JsonWebKey & { kid?: string; use?: string; alg?: string }>;
}

export type JwksFetcher = () => Promise<JwksDocument>;

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
}

interface JwtPayload {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  scope?: unknown;
  scp?: unknown;
}

const SUPPORTED_ALGS = new Set(["RS256", "ES256"]);

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new OAuthAuthError(401, "invalid_token", "malformed bearer token encoding");
  }
  try {
    const json = Buffer.from(segment, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new OAuthAuthError(401, "invalid_token", "malformed bearer token payload");
  }
}

function extractScopes(payload: JwtPayload): Set<string> {
  const scopes = new Set<string>();
  if (typeof payload.scope === "string") {
    for (const item of payload.scope.split(/\s+/)) {
      const trimmed = item.trim();
      if (trimmed) {
        scopes.add(trimmed);
      }
    }
  }
  if (Array.isArray(payload.scp)) {
    for (const item of payload.scp) {
      if (typeof item === "string" && item.trim()) {
        scopes.add(item.trim());
      }
    }
  }
  return scopes;
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") {
    return aud === expected;
  }
  if (Array.isArray(aud)) {
    return aud.some((item) => typeof item === "string" && item === expected);
  }
  return false;
}

export function buildProtectedResourceMetadata(
  config: OAuthResourceServerConfig,
): Record<string, unknown> {
  return {
    resource: config.resourceUrl,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [...config.requiredScopes],
  };
}

export class OAuth2TokenVerifier {
  private cachedKeys: Array<{ kid?: string; alg?: string; key: KeyObject }> = [];
  private cacheExpiresAtMs = 0;
  private readonly fetchJwks: JwksFetcher;
  private readonly nowMs: () => number;

  constructor(
    private readonly config: OAuthResourceServerConfig,
    options?: {
      fetchJwks?: JwksFetcher;
      nowMs?: () => number;
    },
  ) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.fetchJwks =
      options?.fetchJwks ??
      (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
          const response = await fetch(this.config.jwksUri, {
            method: "GET",
            headers: { Accept: "application/json" },
            redirect: "error",
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`JWKS HTTP ${response.status}`);
          }
          const parsed = (await response.json()) as unknown;
          if (
            !parsed ||
            typeof parsed !== "object" ||
            !Array.isArray((parsed as { keys?: unknown }).keys)
          ) {
            throw new Error("invalid JWKS shape");
          }
          return parsed as JwksDocument;
        } finally {
          clearTimeout(timer);
        }
      });
  }

  private async getCandidateKeys(
    alg: string,
    kid: string | undefined,
    forceRefresh = false,
  ): Promise<KeyObject[]> {
    const now = this.nowMs();
    if (forceRefresh || now >= this.cacheExpiresAtMs || this.cachedKeys.length === 0) {
      let doc: JwksDocument;
      try {
        doc = await this.fetchJwks();
      } catch {
        throw new OAuthAuthError(401, "invalid_token", "unable to load signing keys");
      }
      const parsedKeys: Array<{ kid?: string; alg?: string; key: KeyObject }> = [];
      for (const rawKey of doc.keys ?? []) {
        if (!rawKey || typeof rawKey !== "object") {
          continue;
        }
        if (rawKey.use && rawKey.use !== "sig") {
          continue;
        }
        try {
          const key = createPublicKey({ key: rawKey, format: "jwk" });
          parsedKeys.push({
            kid: typeof rawKey.kid === "string" ? rawKey.kid : undefined,
            alg: typeof rawKey.alg === "string" ? rawKey.alg : undefined,
            key,
          });
        } catch {
          // Skip unusable keys
        }
      }
      this.cachedKeys = parsedKeys;
      this.cacheExpiresAtMs = now + this.config.jwksCacheTtlMs;
    }

    const expectedKeyType = alg === "RS256" ? "rsa" : "ec";
    return this.cachedKeys
      .filter((entry) => {
        if (entry.key.asymmetricKeyType !== expectedKeyType) {
          return false;
        }
        if (entry.alg && entry.alg !== alg) {
          return false;
        }
        if (kid && entry.kid && entry.kid !== kid) {
          return false;
        }
        if (kid && !entry.kid) {
          return false;
        }
        return true;
      })
      .map((entry) => entry.key);
  }

  private verifySignature(
    alg: string,
    signingInput: Buffer,
    signature: Buffer,
    keys: KeyObject[],
  ): boolean {
    for (const key of keys) {
      try {
        const ok =
          alg === "ES256"
            ? verify(
                "sha256",
                signingInput,
                { key, dsaEncoding: "ieee-p1363" },
                signature,
              )
            : verify("sha256", signingInput, key, signature);
        if (ok) {
          return true;
        }
      } catch {
        // Try next candidate key
      }
    }
    return false;
  }

  async verifyBearerHeader(authorizationHeader: string | undefined): Promise<AuthenticatedPrincipal> {
    const header = (authorizationHeader ?? "").trim();
    if (!header.startsWith("Bearer ")) {
      throw new OAuthAuthError(401, "invalid_token", "missing bearer token");
    }
    const token = header.slice(7).trim();
    if (!token || token.length > 8192) {
      throw new OAuthAuthError(401, "invalid_token", "invalid bearer token");
    }

    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new OAuthAuthError(401, "invalid_token", "malformed JWT structure");
    }

    const headerObj = decodeBase64UrlJson(parts[0]) as JwtHeader;
    const alg = typeof headerObj.alg === "string" ? headerObj.alg : "";
    if (!SUPPORTED_ALGS.has(alg)) {
      throw new OAuthAuthError(401, "invalid_token", "unsupported token signing algorithm");
    }
    const kid = typeof headerObj.kid === "string" && headerObj.kid.trim() ? headerObj.kid : undefined;

    const payload = decodeBase64UrlJson(parts[1]) as JwtPayload;
    if (!/^[A-Za-z0-9_-]+$/.test(parts[2])) {
      throw new OAuthAuthError(401, "invalid_token", "malformed token signature");
    }

    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "ascii");
    const signature = Buffer.from(parts[2], "base64url");

    let keys = await this.getCandidateKeys(alg, kid, false);
    let verified = this.verifySignature(alg, signingInput, signature, keys);
    if (!verified) {
      keys = await this.getCandidateKeys(alg, kid, true);
      verified = this.verifySignature(alg, signingInput, signature, keys);
    }
    if (!verified) {
      throw new OAuthAuthError(401, "invalid_token", "token signature verification failed");
    }

    const nowSeconds = Math.floor(this.nowMs() / 1000);
    const skew = this.config.clockSkewSeconds;

    if (typeof payload.iss !== "string" || payload.iss.replace(/\/+$/, "") !== this.config.issuer) {
      throw new OAuthAuthError(401, "invalid_token", "token issuer is not trusted");
    }
    if (!audienceMatches(payload.aud, this.config.audience)) {
      throw new OAuthAuthError(401, "invalid_token", "token audience mismatch");
    }
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      throw new OAuthAuthError(401, "invalid_token", "token missing exp claim");
    }
    if (payload.exp <= nowSeconds - skew) {
      throw new OAuthAuthError(401, "invalid_token", "token has expired");
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > nowSeconds + skew) {
        throw new OAuthAuthError(401, "invalid_token", "token is not yet valid");
      }
    }
    if (payload.iat !== undefined) {
      if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > nowSeconds + skew) {
        throw new OAuthAuthError(401, "invalid_token", "token issued-at claim is invalid");
      }
    }

    const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!subject) {
      throw new OAuthAuthError(401, "invalid_token", "token missing sub claim");
    }
    if (!this.config.allowedSubjects.has(subject)) {
      throw new OAuthAuthError(403, "forbidden", "authenticated principal is not authorized");
    }

    const tokenScopes = extractScopes(payload);
    for (const required of this.config.requiredScopes) {
      if (!tokenScopes.has(required)) {
        throw new OAuthAuthError(403, "insufficient_scope", "token lacks required MCP scope");
      }
    }

    return {
      subject,
      scopes: [...tokenScopes],
      expiresAt: Math.floor(payload.exp),
    };
  }
}
