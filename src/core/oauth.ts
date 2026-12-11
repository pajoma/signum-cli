/**
 * `signum auth login --web` (STORY-01, REQ-004): OAuth 2.0 authorization code with PKCE on a loopback
 * redirect (RFC 8252), against a Signum application that is its own authorization server —
 * `Signum.Authorization.AppGrants`, where the user allows the CLI on a consent page and the CLI acts
 * with an App Grant: never more rights than the user, and possibly fewer.
 *
 * The CLI is a PUBLIC client: it holds no secret, which is why PKCE and the loopback redirect protect the
 * code. The App registered for it (client_id `signum-cli` by default) allows `http://127.0.0.1/callback`
 * on any port, as RFC 8252 §7.3 asks of the server.
 *
 * Everything is discovered at runtime from `.well-known/openid-configuration` (AC-01.2); nothing about the
 * server is hard-coded except the standard paths of the protocol.
 *
 * What comes back:
 *   - the ACCESS TOKEN is an ordinary Signum token — it goes in the same header, rotates by `New_Token` the
 *     same way — but it is limited to the Grant, and expires after the App session (8 hours by default);
 *   - the REFRESH TOKEN gets a new one when it does (`refreshGrantToken`), until the Grant is revoked.
 *
 * `auth logout` revokes the refresh token (RFC 7009), which revokes the Grant server-side: unlike the
 * browser-handoff token, this credential CAN be ended from the CLI.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NotAuthenticatedError, TransportError, UsageError } from "./errors.ts";
import { buildUrl } from "./http.ts";

export const DEFAULT_CLIENT_ID = "signum-cli";

/** How long the browser has to come back to the loopback listener. */
export const CALLBACK_TIMEOUT_MS = 5 * 60_000;

export interface AuthorizationServer {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string | undefined;
}

export interface GrantTokens {
  accessToken: string;
  refreshToken: string | undefined;
}

const b64url = (b: Buffer): string => b.toString("base64url");

async function send(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    // Never followed: a redirect here means the server is not what discovery said it is.
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new TransportError(`could not reach ${new URL(url).origin}`, {
      hint: "Check the URL and network. Is the application running and reachable?",
      cause: err,
    });
  }
}

/**
 * The endpoints of the application's authorization server. A 404 is the ordinary answer of an
 * application without `Signum.Authorization.AppGrants`, and is reported as that, with the alternative.
 */
export async function discover(baseUrl: string, timeoutMs = 30_000): Promise<AuthorizationServer> {
  const res = await send(buildUrl(baseUrl, ".well-known/openid-configuration"), { headers: { accept: "application/json" } }, timeoutMs);
  if (res.status === 404) {
    throw new UsageError(`${baseUrl} has no OAuth authorization server, so --web cannot log in there`, {
      hint:
        "--web needs the application to install Signum.Authorization.AppGrants and register an App for\n" +
        "the CLI. Without it, use the browser token handoff: signum auth login --url " + baseUrl,
    });
  }
  const doc = res.ok ? await res.json().catch(() => undefined) as Record<string, unknown> | undefined : undefined;
  const authorizationEndpoint = doc?.["authorization_endpoint"];
  const tokenEndpoint = doc?.["token_endpoint"];
  if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") {
    throw new TransportError(`${baseUrl} answered the OAuth discovery request with ${res.status}, not a usable configuration`);
  }
  const revocation = doc?.["revocation_endpoint"];
  return { authorizationEndpoint, tokenEndpoint, revocationEndpoint: typeof revocation === "string" ? revocation : undefined };
}

/** An OAuth error response as one line: `invalid_grant: The refresh token is no longer valid.` */
async function oauthError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const description = typeof body["error_description"] === "string" ? `: ${body["error_description"]}` : "";
    if (typeof body["error"] === "string") return `${body["error"]}${description}`;
  } catch {
    // not JSON
  }
  return `HTTP ${res.status}`;
}

async function tokenRequest(server: AuthorizationServer, form: Record<string, string>, timeoutMs: number): Promise<GrantTokens> {
  const res = await send(server.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  }, timeoutMs);
  if (!res.ok) {
    throw new NotAuthenticatedError(`the authorization server refused the token request (${await oauthError(res)})`);
  }
  const body = await res.json() as Record<string, unknown>;
  const accessToken = body["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") {
    throw new NotAuthenticatedError("the authorization server answered without an access token");
  }
  const refreshToken = body["refresh_token"];
  return { accessToken, refreshToken: typeof refreshToken === "string" && refreshToken !== "" ? refreshToken : undefined };
}

export interface LoopbackLogin {
  /** The URL the user opens: the application's consent page, by way of its authorization endpoint. */
  authorizeUrl: string;
  /** Resolves with the tokens once the browser came back and the code was exchanged. */
  tokens: Promise<GrantTokens>;
  close(): void;
}

/**
 * Start the flow: a one-shot listener on 127.0.0.1 (an OS-chosen port), and the authorization URL that
 * sends the browser back to it. `state` ties the answer to this request (AC-01.3); PKCE ties the code to
 * this process, so a code that leaks from the browser is useless anywhere else.
 */
export function startLoopbackLogin(
  server: AuthorizationServer,
  options: { clientId: string; consent: boolean; timeoutMs?: number },
): LoopbackLogin {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));

  let settle: { resolve: (code: string) => void; reject: (err: Error) => void } | undefined;
  const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject }; });

  const page = (title: string, text: string, status = 200): Response =>
    new Response(
      `<!doctype html><meta charset="utf-8"><title>signum</title>` +
      `<body style="font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem">` +
      `<h2>${title}</h2><p>${text}</p></body>`,
      { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
    );

  const stateMatches = (given: string | null): boolean => {
    if (given === null) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(state);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  let listener: ReturnType<typeof Bun.serve>;
  try {
    listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/callback") return new Response("not found", { status: 404 });
        const q = url.searchParams;
        // Anything without our state is not the answer to our request: ignored, the flow keeps waiting.
        if (!stateMatches(q.get("state"))) return page("Not for this login", "This answer does not belong to the login signum is waiting for.", 400);
        const error = q.get("error");
        if (error !== null) {
          const description = q.get("error_description");
          settle?.reject(new NotAuthenticatedError(
            error === "access_denied" ? "access was denied in the browser" : `the authorization server answered ${error}${description ? `: ${description}` : ""}`,
          ));
          return page("signum was not allowed", "Nothing was stored. You can close this tab.");
        }
        const value = q.get("code");
        if (value === null || value === "") return page("No code", "The answer carried no authorization code.", 400);
        settle?.resolve(value);
        return page("signum is allowed", "Return to your terminal; you can close this tab.");
      },
    });
  } catch (err) {
    throw new TransportError("could not open a loopback listener on 127.0.0.1 for the browser to return to", {
      hint: "Another program may be blocking local ports. The browser token handoff works without one:\n  signum auth login --url <url>",
      cause: err,
    });
  }

  const redirectUri = `http://127.0.0.1:${listener.port}/callback`;
  const query = new URLSearchParams({
    client_id: options.clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    // The refresh token: an App session ends after hours, the Grant does not
    scope: "offline_access",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(options.consent ? { prompt: "consent" } : {}),
  });
  const authorizeUrl = `${server.authorizationEndpoint}${server.authorizationEndpoint.includes("?") ? "&" : "?"}${query}`;

  const timeoutMs = options.timeoutMs ?? CALLBACK_TIMEOUT_MS;
  const timer = setTimeout(
    () => settle?.reject(new NotAuthenticatedError(`no answer from the browser within ${Math.round(timeoutMs / 60_000)} minutes`, {
      hint: "Run the login again and complete it in the browser; the link works only for this run.",
    })),
    timeoutMs,
  );
  const close = (): void => {
    clearTimeout(timer);
    // Graceful: the page answering the browser is still on its way out
    void listener.stop();
  };

  const tokens = code
    .then((c) => tokenRequest(server, {
      grant_type: "authorization_code",
      code: c,
      redirect_uri: redirectUri,
      client_id: options.clientId,
      code_verifier: verifier,
    }, 30_000))
    .finally(close);

  return { authorizeUrl, tokens, close };
}

/** A new access token for a Grant, when the App session ended (RFC 6749 §6). */
export async function refreshGrantToken(
  baseUrl: string,
  clientId: string,
  refreshToken: string,
  timeoutMs = 30_000,
): Promise<GrantTokens> {
  const server = await discover(baseUrl, timeoutMs);
  return await tokenRequest(server, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }, timeoutMs);
}

/**
 * Revoke the refresh token (RFC 7009); a Signum App Grants server revokes the whole Grant with it.
 * Returns undefined on success, else why it did not happen — the caller still forgets the credential.
 */
export async function revokeGrant(baseUrl: string, clientId: string, refreshToken: string, timeoutMs = 30_000): Promise<string | undefined> {
  try {
    const server = await discover(baseUrl, timeoutMs);
    if (server.revocationEndpoint === undefined) return "the application has no revocation endpoint";
    const res = await send(server.revocationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }),
    }, timeoutMs);
    return res.ok ? undefined : await oauthError(res);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Open the system browser at `url`, best effort: the URL is always printed as well (AC-01.9), so a
 * failure here, or a machine without a browser, costs nothing but a copy.
 */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  // rundll32 rather than `cmd /c start`, which would split the URL at every `&`
  const command = platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url]
    : platform === "darwin" ? ["open", url]
    : ["xdg-open", url];
  try {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
