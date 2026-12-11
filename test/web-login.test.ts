/**
 * `auth login --web` (STORY-01): OAuth authorization code with PKCE on a loopback redirect, against an
 * application that is its own authorization server (Signum.Authorization.AppGrants), plus what follows
 * from it: the access token renewed by the refresh token, and `auth logout` revoking the Grant.
 *
 * The mock application plays the authorization server — discovery, authorize, token, revoke — and checks
 * what a real one would: the PKCE verifier against the challenge, the redirect URI, single-use codes. The
 * browser is played by the test's `openUrl`, which follows the redirects as a browser would.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import type { Io } from "../src/core/ctx.ts";
import { CliError, ExitCode, exitCodeOf } from "../src/core/errors.ts";
import { loadCredential } from "../src/core/credentials.ts";

const REFLECTION = {
  Order: {
    kind: "Entity", entityKind: "Main", niceName: "Order", queryDefined: true,
    members: { Id: { type: { name: "number" } }, Name: { type: { name: "string" } } },
  },
};

const AUTHENTICATION = "System.Security.Authentication.AuthenticationException";

interface AuthServerState {
  /** Answer the consent page with a denial instead of a code. */
  deny: boolean;
  /** The query of the last authorize request, as the browser sent it. */
  authorize: URLSearchParams | undefined;
  codes: Map<string, { challenge: string; redirectUri: string; clientId: string }>;
  access: Set<string>;
  refresh: Set<string>;
  revoked: string[];
  issued: number;
}

let state: AuthServerState;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let withoutAppGrants: ReturnType<typeof Bun.serve>;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function issue(): Record<string, string> {
  state.issued++;
  const access = `access-${state.issued}`;
  const refresh = `refresh-${state.issued}`;
  state.access.add(access);
  state.refresh.add(refresh);
  return { access_token: access, refresh_token: refresh, token_type: "Bearer" };
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/.well-known/openid-configuration") {
        return json({
          issuer: `${base}/`,
          authorization_endpoint: `${base}/api/connect/authorize`,
          token_endpoint: `${base}/api/connect/token`,
          revocation_endpoint: `${base}/api/connect/revoke`,
        });
      }

      // The consent page, already answered: straight back to the redirect URI
      if (path === "/api/connect/authorize") {
        const q = url.searchParams;
        state.authorize = q;
        const back = new URL(q.get("redirect_uri") as string);
        back.searchParams.set("state", q.get("state") as string);
        if (state.deny) {
          back.searchParams.set("error", "access_denied");
        } else {
          const code = `code-${state.codes.size + 1}`;
          state.codes.set(code, { challenge: q.get("code_challenge") as string, redirectUri: q.get("redirect_uri") as string, clientId: q.get("client_id") as string });
          back.searchParams.set("code", code);
        }
        return new Response(null, { status: 302, headers: { location: back.toString() } });
      }

      if (path === "/api/connect/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "authorization_code") {
          const code = state.codes.get(form.get("code") as string);
          state.codes.delete(form.get("code") as string); // once
          const verified = code !== undefined &&
            createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === code.challenge &&
            form.get("redirect_uri") === code.redirectUri && form.get("client_id") === code.clientId;
          return verified ? json(issue()) : json({ error: "invalid_grant", error_description: "The code is not valid." }, 400);
        }
        if (form.get("grant_type") === "refresh_token") {
          const refresh = form.get("refresh_token") as string;
          if (!state.refresh.has(refresh)) return json({ error: "invalid_grant", error_description: "The refresh token is no longer valid." }, 400);
          state.refresh.delete(refresh); // rolling
          return json(issue());
        }
        return json({ error: "unsupported_grant_type" }, 400);
      }

      if (path === "/api/connect/revoke" && req.method === "POST") {
        const token = new URLSearchParams(await req.text()).get("token") as string;
        state.revoked.push(token);
        state.refresh.delete(token);
        state.access.clear(); // the Grant is revoked: its access tokens stop working too
        return new Response(null, { status: 200 });
      }

      if (path === "/api/reflection/types") return json(REFLECTION);

      const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (bearer === undefined || !state.access.has(bearer)) {
        return json({ exceptionType: AUTHENTICATION, exceptionMessage: "The session of signum-cli has expired, log in again" }, 403);
      }
      if (path === "/api/auth/currentUser") return json({ userName: "maggie.manager" });
      if (path === "/api/entity/Order/42") return new Response(`{"Type":"Order","id":42,"ticks":"1","toStr":"Order 42","modified":false,"name":"Acme"}`, { headers: { "content-type": "application/json" } });
      return json({ exceptionMessage: "unhandled" }, 404);
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  withoutAppGrants = Bun.serve({ port: 0, fetch: () => json({ exceptionMessage: "not found" }, 404) });
});
afterAll(() => {
  server.stop(true);
  withoutAppGrants.stop(true);
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "signum-web-login-"));
  state = { deny: false, authorize: undefined, codes: new Map(), access: new Set(), refresh: new Set(), revoked: [], issued: 0 };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The browser: open the authorization URL and follow the redirect back to the CLI's listener. */
function browser(url: string): boolean {
  void (async () => {
    const consent = await fetch(url, { redirect: "manual" });
    const back = consent.headers.get("location");
    if (back !== null) await fetch(back);
  })();
  return true;
}

interface Result { code: ExitCode; out: string; err: string }

async function cli(argv: string[], o: { openUrl?: (url: string) => boolean } = {}): Promise<Result> {
  let out = "", err = "";
  const io: Io = {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    stdoutIsTty: false,
    stdinIsTty: false,
    env: { SIGNUM_CONFIG_DIR: dir, SIGNUM_CALLER_CONTEXT: "automated" } as NodeJS.ProcessEnv,
    readStdin: async () => "",
    openUrl: o.openUrl ?? browser,
  };
  try {
    return { code: await run(argv, io), out, err };
  } catch (e) {
    err += `error: ${e instanceof Error ? e.message : String(e)}\n`;
    if (e instanceof CliError && e.hint !== undefined) err += e.hint + "\n";
    return { code: exitCodeOf(e), out, err };
  }
}

const env = (): NodeJS.ProcessEnv => ({ SIGNUM_CONFIG_DIR: dir }) as NodeJS.ProcessEnv;
const webLogin = (...extra: string[]) => cli(["auth", "login", "--url", base, "--web", ...extra]);

describe("auth login --web", () => {
  it("allows signum in the browser and stores the App Grant: access and refresh token (AC-01.1, AC-01.3)", async () => {
    const r = await webLogin("-o", "table");
    expect(r.code).toBe(ExitCode.Ok);
    expect(r.out).toContain(`Logged in to ${base} as maggie.manager, through the App 'signum-cli'`);
    // The authorization URL is printed, for a browser that does not open (AC-01.9)
    expect(r.err).toContain(`${base}/api/connect/authorize?`);

    const q = state.authorize as URLSearchParams;
    expect(q.get("client_id")).toBe("signum-cli");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("scope")).toBe("offline_access");
    expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(q.has("prompt")).toBe(false);

    const stored = loadCredential(base, env())?.credential;
    expect(stored).toMatchObject({ source: "app-grant", token: "access-1", refreshToken: "refresh-1", clientId: "signum-cli" });

    const status = await cli(["auth", "status", "--url", base, "-o", "table"]);
    expect(status.out).toContain("App Grant for 'signum-cli'");
    expect(status.out).toContain("maggie.manager");
    const json = JSON.parse((await cli(["auth", "status", "--url", base, "--json"])).out) as Record<string, unknown>;
    expect(json).toMatchObject({ mechanism: "app-grant", clientId: "signum-cli", authenticated: true, user: "maggie.manager" });
  });

  it("--consent asks for the consent page again, --client-id names another App", async () => {
    const r = await webLogin("--consent", "--client-id", "my-cli");
    expect(r.code).toBe(ExitCode.Ok);
    expect(state.authorize?.get("prompt")).toBe("consent");
    expect(state.authorize?.get("client_id")).toBe("my-cli");
    expect(loadCredential(base, env())?.credential.clientId).toBe("my-cli");
  });

  it("stores nothing when access is denied in the browser", async () => {
    state.deny = true;
    const r = await webLogin();
    expect(r.code).toBe(ExitCode.NotAuthenticated);
    expect(r.err).toContain("access was denied in the browser");
    expect(loadCredential(base, env())).toBeUndefined();
  });

  it("ignores an answer that does not carry the request's state (AC-01.3)", async () => {
    const forged = (url: string): boolean => {
      void (async () => {
        const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location") as string);
        back.searchParams.set("state", "forged");
        expect((await fetch(back)).status).toBe(400);
        // the real answer still arrives, and is the one taken
        back.searchParams.set("state", state.authorize?.get("state") as string);
        await fetch(back);
      })();
      return true;
    };
    const r = await cli(["auth", "login", "--url", base, "--web"], { openUrl: forged });
    expect(r.code).toBe(ExitCode.Ok);
  });

  it("says so when the application has no authorization server, and offers the token handoff", async () => {
    const r = await cli(["auth", "login", "--url", `http://127.0.0.1:${withoutAppGrants.port}`, "--web"]);
    expect(r.code).toBe(ExitCode.Usage);
    expect(r.err).toContain("has no OAuth authorization server");
    expect(r.err).toContain("Signum.Authorization.AppGrants");
  });
});

describe("an App Grant renews itself, and logout revokes it", () => {
  it("renews the access token with the refresh token when the App session ended, and stores both", async () => {
    expect((await webLogin()).code).toBe(ExitCode.Ok);
    state.access.clear(); // the App session expired

    const r = await cli(["get", "Order", "42", "--url", base, "--json"]);
    expect(r.code).toBe(ExitCode.Ok);
    expect(r.out).toContain("Acme");

    // The refresh token rolled: the old one is gone, the new one stored with the new access token
    expect(loadCredential(base, env())?.credential).toMatchObject({ token: "access-2", refreshToken: "refresh-2" });
  });

  it("asks for a new consent when the Grant was revoked in the application", async () => {
    expect((await webLogin()).code).toBe(ExitCode.Ok);
    state.access.clear();
    state.refresh.clear(); // revoked by the user in the application

    const r = await cli(["get", "Order", "42", "--url", base, "--json"]);
    expect(r.code).toBe(ExitCode.NotAuthenticated);
    expect(r.err).toContain("could not be renewed");
    expect(r.err).toContain(`signum auth login --url ${base}`);
  });

  it("auth logout revokes the Grant in the application, then forgets the credential", async () => {
    expect((await webLogin()).code).toBe(ExitCode.Ok);

    const r = await cli(["auth", "logout", "--url", base]);
    expect(r.code).toBe(ExitCode.Ok);
    expect(state.revoked).toEqual(["refresh-1"]);
    expect(r.out).toContain("Access of 'signum-cli' revoked");
    expect(r.err).not.toContain("local only");
    expect(loadCredential(base, env())).toBeUndefined();
  });
});
