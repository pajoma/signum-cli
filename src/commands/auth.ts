/**
 * `signum auth login|status|logout`
 *
 * STORY-12 (browser token handoff — the ONLY viable mechanism for the target app),
 * STORY-06 (identity check), STORY-04 (persistence), STORY-09 (never prompt without a TTY),
 * STORY-11 (never print a credential).
 */

import type { Ctx } from "../core/ctx.ts";
import { ExitCode, NotAuthenticatedError, TransportError, UsageError } from "../core/errors.ts";
import { renderDocument } from "../core/output.ts";
import {
  defaultCredentialUrl, deleteAllCredentials, deleteCredential, loadCredential, permissionsAreUnenforceable, saveCredential,
  setDefaultTarget, storedCredentialUrls,
} from "../core/credentials.ts";
import { authHeaderFor, DEFAULT_AUTH_HEADER, instanceForUrl, listInstances, resolveInstance, validateUrl } from "../core/instances.ts";
import { normalizeUrl } from "../core/text.ts";
import { appVersionFrom, Explained, SignumHttp } from "../core/http.ts";
import { flag, opt } from "../core/ctx.ts";
import { explainSink, resolveTarget } from "../core/target.ts";
import { handoffInstructions, loginCommand } from "../core/handoff.ts";
import { listenForToken } from "../core/capture.ts";
import { DEFAULT_CLIENT_ID, discover, openBrowser, revokeGrant, startLoopbackLogin, type GrantTokens } from "../core/oauth.ts";

/** Generic form, for error hints where no target URL is known (`auth status` on a fresh install). */

/**
 * The interactive preamble, shaped after `aws login --remote`.
 *
 * Three things that style gets right and a generic instruction block does not:
 *   • it says the browser will NOT be opened, so nobody waits for one — and here that is a
 *     standing fact rather than a mode, because `--web` needs an OpenID module the target
 *     application does not have (ADR 0008)
 *   • it prints the CONCRETE url, which is clickable in most terminals, instead of `<url>`
 *   • it prompts inline, so the next thing you do is on the line your cursor is already on
 */
function handoffPreamble(url: string, snippet: string | undefined): string {
  if (snippet === undefined) {
    return [
      "Browser will not be opened automatically.",
      "Please sign in at",
      `  ${url}`,
      "",
      "Then open the browser console and run",
      '  sessionStorage.getItem("authToken")',
      "",
      "",
    ].join("\n");
  }
  // AC-12.9: the snippet hands the token over itself; pasting stays offered beside it (AC-12.1).
  return [
    "Browser will not be opened automatically.",
    "Please sign in at",
    `  ${url}`,
    "",
    "Then, in the browser console of a tab on that site, run this line to send the token here:",
    `  ${snippet}`,
    "",
    'Or run sessionStorage.getItem("authToken") there and paste the value below.',
    "",
    "",
  ].join("\n");
}

async function login(ctx: Ctx): Promise<ExitCode> {
  // The target as named, by --url or -i: a login is never to a defaulted target.
  const url = ctx.named;
  if (url === undefined) {
    throw new UsageError("--url is required to log in", {
      hint: "signum auth login --url https://app.example",
    });
  }

  // A token given as an ARGUMENT is refused, loudly. `--token` is boolean, so a value after it
  // lands in positionals — where login ignored it, prompted anyway, and said nothing. The user's
  // token was then sitting in their shell history and their process list for no benefit at all,
  // which is the precise failure AC-12.1 exists to prevent. Checked before choosing the mechanism, so
  // a token typed after a bare `auth login` is refused as well, not silently dropped by the browser login.
  const tokenLogin = loginCommand(url, ctx.args.flags.instance) + " --token";
  const stray = ctx.args.positionals[1];
  if (stray !== undefined) {
    throw new UsageError("the token must not be passed as an argument", {
      hint:
        "It is now in your shell history and was visible in the process list, so treat it as\n" +
        "compromised: obtain a fresh one and clear the entry (`history -d`, or your shell's\n" +
        "equivalent).\n\n" +
        "Run the command WITHOUT the token and paste it at the prompt, or pipe it:\n" +
        "  " + tokenLogin + "\n" +
        '  printf %s "$TOKEN" | ' + tokenLogin + "\n",
    });
  }

  // The browser login (STORY-01) is the default: nothing to copy, the user chooses what signum may do,
  // the token renews itself and logout revokes it. It needs Signum.Authorization.AppGrants; without it,
  // `--token` is the browser handoff (STORY-12), which works against any Signum application.
  // `--with-token` is its older name. `--web` is accepted, and says the default out loud.
  const handoffLogin = flag(ctx, "token") || flag(ctx, "with-token");
  if (handoffLogin && flag(ctx, "web")) throw new UsageError("--token and --web are two ways to log in: choose one");
  if (!handoffLogin) return await webLogin(ctx, url);
  const handoff = handoffInstructions(url, ctx.args.flags.instance);

  // Never an argument, which would leak into shell history and the process list (AC-12.1). But
  // "not an argument" does not have to mean "not typed": a hidden read from the terminal keeps the
  // token out of both, and refusing to prompt made the CLI's own GETTING STARTED line — the second
  // thing a new user runs — fail every time with "no token on stdin".
  //
  // AC-12.8 asked for exactly this ("terminal echo suppressed while pasting on a TTY"). It was
  // amended away in #78 on the reasoning that TTY paste is refused — circular, since the refusal was
  // the problem. Reinstated.
  let token: string;
  if (ctx.io.stdinIsTty) {
    if (ctx.io.prompt === undefined) {
      // No way to ask and nothing piped. Refusing beats hanging (STORY-09).
      throw new UsageError("no token on stdin", {
        hint: "The token is read from stdin so it never appears in shell history.\n\n" + handoff,
      });
    }
    // Assisted capture (AC-12.9) races the paste: whichever brings a token first wins, and the other
    // is withdrawn. Not under --explain, which stores nothing and so has nothing to wait for.
    const listener = ctx.args.flags.explain ? undefined : listenForToken(url);
    ctx.io.err(handoffPreamble(url, listener?.snippet));
    const withdraw = new AbortController();
    try {
      const pasted = ctx.io.prompt(
        listener !== undefined ? "Waiting for the token; or paste it: " : "Enter the token displayed in your browser: ",
        { hidden: true, signal: withdraw.signal },
      ).then((t) => ({ token: t, via: "paste" as const }));
      const sent = listener?.token.then((t) => ({ token: t, via: "browser" as const }));
      const first = await (sent !== undefined ? Promise.race([pasted, sent]) : pasted);
      token = first.token.trim();
      // Silence is safe but disorienting for a value this long — you cannot see a truncated paste.
      // A character count confirms something arrived without putting the token on screen or in
      // scrollback. The immediate currentUser check is what catches a bad one either way (AC-12.3).
      if (token !== "") {
        ctx.io.err(first.via === "browser" ? "\nReceived the token from the browser.\n" : `Received ${token.length} characters.\n`);
      }
    } finally {
      withdraw.abort();
      listener?.close();
    }
  } else {
    token = (await ctx.io.readStdin()).trim();
  }
  if (token === "") {
    throw new UsageError("empty token on stdin", { hint: handoff });
  }

  // Validate before storing, so a bad paste fails now rather than mysteriously later.
  // A malformed token degrades silently to anonymous server-side, so this check is required (AC-12.3).
  //
  // `onTokenRotated` is REQUIRED here, not optional (Brooks review): validation runs before any
  // credential exists, so the default handler — `rotateCredential`, which updates the stored
  // one — would fail with "no stored credential to rotate" and abort the login. A token old
  // enough to trigger rotation on its very first use is exactly the token a user pastes out of
  // a browser session that has been open a while, and losing the replacement costs them another
  // handoff (AC-04.4, AC-12.12). Capture it locally and store it instead of the submitted one.
  let rotated: string | undefined;
  const http = new SignumHttp({
    baseUrl: url,
    token,
    authHeader: authHeaderFor(url, ctx.io.env),
    timeoutMs: ctx.args.flags.timeoutMs,
    trace: ctx.args.flags.verbose ? (l) => ctx.io.err(l) : undefined,
    onTokenRotated: (fresh) => { rotated = fresh; },
    // `auth login --explain` shows the verification request, token redacted, and stores nothing.
    explain: explainSink(ctx),
    env: ctx.io.env,
  });

  // A bad paste can surface two different ways, depending on the target application, and both must
  // land on the handoff instructions rather than a generic "re-authenticate" hint (AC-12.3).
  //
  // The authenticator chain is Token -> AnonymousUser -> AllowAnonymous -> Invalid(throws)
  // (`AuthTokensServer.cs:27-30`). A malformed token makes TokenAuthenticator return null rather
  // than throw (`:66-74`), so what happens next depends on whether the app configures
  // `AuthLogic.AnonymousUser`:
  //
  //   configured    -> the anonymous user is adopted, and `currentUser` returns 200 with a NULL
  //                    body, because it maps the anonymous user to null (`AuthController.cs:108-113`)
  //   NOT configured -> `currentUser` carries no [SignumAllowAnonymous], so InvalidAuthenticator
  //                    throws AuthenticationException("No authentication information found!") -> 403
  //
  // The second is what the target application does (observed live, #83). Only the first was
  // handled, so a bad paste there produced http.ts's generic 403 hint and never showed the user
  // how to obtain a correct token.
  let res: { body: unknown };
  try {
    res = await http.request<unknown>({ method: "GET", path: "api/auth/currentUser" });
  } catch (err) {
    if (err instanceof NotAuthenticatedError) {
      throw new NotAuthenticatedError("the server rejected this token", {
        hint:
          "The token is wrong, truncated, expired against a changed password, or from a different\n" +
          "application. Check you copied the whole value.\n\n" + handoff,
      });
    }
    throw err; // transport, timeout, anything else — report it as itself
  }

  const user = res.body;
  if (user === null || user === undefined || user === "") {
    throw new NotAuthenticatedError("the token was accepted but resolved to no user (anonymous)", {
      hint:
        "This application configures an anonymous user, so Signum degraded the token instead of\n" +
        "rejecting it — which almost certainly means the token is wrong, truncated, or from a\n" +
        "different application.\n\n" + handoff,
    });
  }

  const now = new Date().toISOString();
  const path = saveCredential(
    {
      url,
      token: rotated ?? token,
      source: "browser-handoff",
      savedAt: now,
      ...(rotated !== undefined ? { rotatedAt: now } : {}),
    },
    ctx.io.env,
  );

  const name = userName(user) ?? "(unknown)";
  if (ctx.format === "json" || ctx.format === "ndjson") {
    renderDocument(
      { url, user: name, storedAt: path, rotatedOnLogin: rotated !== undefined },
      { format: ctx.format, write: ctx.io.out },
    );
  } else {
    ctx.io.out(`Logged in to ${url} as ${name}\n`);
    if (rotated !== undefined) {
      // Say so: the token in the user's clipboard is no longer the one that is stored.
      ctx.io.err("The server rotated the token during validation; the replacement was stored.\n");
    }
    ctx.io.err(`Credential stored at ${path} (mode 600).\n`);
    ctx.io.err(
      "This token is your only credential for this application; losing it means repeating the\n" +
      "browser handoff. It does not expire, and rotation is handled automatically.\n",
    );
  }
  return ExitCode.Ok;
}

/**
 * `auth login --web` (STORY-01): the application's own consent page in the browser, then an App Grant —
 * an access token limited to what the user allowed, and a refresh token that renews it (`core/oauth.ts`).
 * Nothing is typed or pasted, and `auth logout` can end it server-side.
 */
async function webLogin(ctx: Ctx, url: string): Promise<ExitCode> {
  if (ctx.args.flags.explain) {
    throw new UsageError("--explain cannot show a browser login", { hint: "Run it without --explain; it stores nothing until you allow it." });
  }
  const clientId = opt(ctx, "client-id") ?? DEFAULT_CLIENT_ID;
  const server = await discover(url, ctx.args.flags.timeoutMs);
  const flow = startLoopbackLogin(server, { clientId, consent: flag(ctx, "consent") });

  let tokens: GrantTokens;
  try {
    const opened = !flag(ctx, "no-browser") && (ctx.io.openUrl ?? openBrowser)(flow.authorizeUrl);
    // Always printed (AC-01.9): the browser may not open, or may be on another screen
    ctx.io.err(
      (opened ? "Opening your browser to allow signum in the application.\nIf it does not open, visit:\n"
        : "Open this address in your browser to allow signum in the application:\n") +
      `  ${flow.authorizeUrl}\n\nWaiting for the browser…\n`,
    );
    tokens = await flow.tokens;
  } finally {
    flow.close();
  }

  // Who the Grant acts as, which also proves the token works before it is stored (AC-12.3)
  let rotated: string | undefined;
  const http = new SignumHttp({
    baseUrl: url,
    token: tokens.accessToken,
    authHeader: authHeaderFor(url, ctx.io.env),
    timeoutMs: ctx.args.flags.timeoutMs,
    trace: ctx.args.flags.verbose ? (l) => ctx.io.err(l) : undefined,
    onTokenRotated: (fresh) => { rotated = fresh; },
    env: ctx.io.env,
  });
  const user = (await http.request<unknown>({ method: "GET", path: "api/auth/currentUser" })).body;
  const name = userName(user) ?? "(unknown)";

  const path = saveCredential(
    {
      url,
      token: rotated ?? tokens.accessToken,
      source: "app-grant",
      savedAt: new Date().toISOString(),
      clientId,
      ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    },
    ctx.io.env,
  );

  if (ctx.format === "json" || ctx.format === "ndjson") {
    renderDocument({ url, user: name, clientId, storedAt: path, refreshable: tokens.refreshToken !== undefined }, { format: ctx.format, write: ctx.io.out });
  } else {
    ctx.io.out(`Logged in to ${url} as ${name}, through the App '${clientId}'\n`);
    ctx.io.err(`Credential stored at ${path}.\n`);
    ctx.io.err(
      "The App never gets more rights than you, and may get fewer: what you allowed on the consent page.\n" +
      (tokens.refreshToken !== undefined ? "The token renews itself when the App session ends. " : "") +
      "`signum auth logout` revokes the access.\n",
    );
  }
  return ExitCode.Ok;
}

function userName(user: unknown): string | undefined {
  if (user === null || typeof user !== "object") return undefined;
  const u = user as Record<string, unknown>;
  for (const key of ["userName", "toStr", "email", "ToStr"]) {
    const v = u[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return undefined;
}

/**
 * Every profile this machine knows (AC-05.4): each registered instance, and each URL with a stored
 * credential that no instance names. A profile is a target — its URL, the credential stored for it,
 * and what is kept per target: the metadata cache and the handle store. Only local state is read;
 * no other target is contacted, and no token is shown.
 */
function profiles(ctx: Ctx): Array<{
  instance: string | null; url: string; credential: "stored" | "none"; active: boolean; default: boolean;
  protected: boolean; authHeader: string;
}> {
  const env = ctx.io.env;
  const active = ctx.target !== undefined ? normalizeUrl(ctx.target) : undefined;
  const fallback = defaultCredentialUrl(env);
  const byUrl = new Map<string, { instance: string | null; url: string; protected: boolean }>();
  for (const i of listInstances(env)) byUrl.set(normalizeUrl(i.url), { instance: i.slug, url: i.url, protected: i.protected === true });
  for (const u of storedCredentialUrls(env)) if (!byUrl.has(normalizeUrl(u))) byUrl.set(normalizeUrl(u), { instance: null, url: u, protected: false });
  return [...byUrl.entries()].map(([key, p]) => ({
    ...p,
    credential: loadCredential(p.url, env) !== undefined ? "stored" as const : "none" as const,
    active: key === active,
    default: fallback !== undefined && key === normalizeUrl(fallback),
    authHeader: authHeaderFor(p.url, env),
  }));
}

function renderProfiles(ctx: Ctx, list: ReturnType<typeof profiles>): void {
  if (list.length === 0) return;
  ctx.io.out("\nProfiles      (* this command's target; default: used when none is named)\n");
  for (const p of list) {
    const marks = [
      p.default ? "default" : "", p.protected ? "protected" : "",
      p.credential === "stored" ? "credential stored" : "no credential",
      p.authHeader !== DEFAULT_AUTH_HEADER ? `token in ${p.authHeader}` : "",
    ].filter((m) => m !== "").join(", ");
    ctx.io.out(`  ${p.active ? "*" : " "} ${(p.instance ?? "-").padEnd(14)} ${p.url}  (${marks})\n`);
  }
}

/**
 * `auth switch <instance|url>`: change the default target (AC-05.2). A flag or variable still wins
 * over it, as the resolution order says — which is reported, since a switch that seems not to take
 * is otherwise baffling.
 */
function switchTarget(ctx: Ctx): ExitCode {
  const named = ctx.args.positionals[1];
  if (named === undefined) {
    throw new UsageError("`auth switch` needs the instance or URL to make the default", { hint: "signum auth switch <instance>   or   signum auth switch <url>" });
  }
  const url = /^https?:\/\//i.test(named) ? validateUrl(named) : resolveInstance(named, ctx.io.env);
  if (!setDefaultTarget(url, ctx.io.env)) {
    const instance = instanceForUrl(url, ctx.io.env);
    throw new UsageError(`no stored credential for ${instance ?? url}, so it cannot be the default`, {
      hint: `Log in first: signum ${instance !== undefined ? `-i ${instance}` : `--url ${url}`} auth login`,
    });
  }
  const instance = instanceForUrl(url, ctx.io.env);
  ctx.io.out(`Default target: ${instance !== undefined ? `${instance} (${url})` : url}\n`);
  const overriding = ["SIGNUM_INSTANCE", "SIGNUM_URL"].filter((v) => (ctx.io.env[v] ?? "") !== "");
  if (overriding.length > 0) {
    ctx.io.err(`note: ${overriding.join(" and ")} ${overriding.length > 1 ? "are" : "is"} set and still take${overriding.length > 1 ? "" : "s"} precedence over the default.\n`);
  }
  return ExitCode.Ok;
}

async function status(ctx: Ctx): Promise<ExitCode> {
  const url = ctx.target;
  const stored = url !== undefined ? loadCredential(url, ctx.io.env) : undefined;
  const envToken = ctx.io.env["SIGNUM_TOKEN"];
  const hasEnvToken = envToken !== undefined && envToken !== "";
  const known = profiles(ctx);

  const report = {
    target: url ?? null,
    instance: url !== undefined ? instanceForUrl(url, ctx.io.env) ?? null : null,
    // An ambient SIGNUM_TOKEN outranks a stored one (see resolveTarget), so say which is in play.
    credential: hasEnvToken ? "environment" : stored !== undefined ? "stored" : "none",
    // How the stored one was obtained: a browser handoff, or an App Grant from `login --web` (and for which App)
    mechanism: !hasEnvToken && stored !== undefined ? stored.credential.source : null,
    clientId: !hasEnvToken && stored?.credential.source === "app-grant" ? stored.credential.clientId ?? DEFAULT_CLIENT_ID : null,
    // A token is NEVER printed, not even truncated (AC-06.3).
    authenticated: false as boolean,
    user: null as string | null,
    callerContext: ctx.caller.context,
    callerSignals: ctx.caller.signals,
    reachable: null as boolean | null,
    // From the response headers (REQ-007): what is deployed, so a report can name it.
    appVersion: null as string | null,
    appBuildTime: null as string | null,
    detail: null as string | null,
    profiles: known,
  };

  if (url === undefined) {
    if (ctx.format === "json" || ctx.format === "ndjson") {
      renderDocument(report, { format: ctx.format, write: ctx.io.out });
    } else {
      ctx.io.out(known.length > 0 ? "No target: none is named and there is no default.\n" : "Not configured.\n");
      if (hasEnvToken) ctx.io.out("SIGNUM_TOKEN is set, but no target URL is — pass --url or set SIGNUM_URL.\n");
      renderProfiles(ctx, known);
      if (known.length > 0) ctx.io.out("\nPick one with -i <instance>, or make it the default: signum auth switch <instance>\n");
      else ctx.io.out("\nLog in in the browser:  signum auth login --url <url>\nOr, without Signum.Authorization.AppGrants, hand over a token.\n" + handoffInstructions() + "\n");
    }
    return ExitCode.NotAuthenticated;
  }

  const target = resolveTarget(ctx);
  if (target.permissionWarning !== undefined) {
    ctx.io.err(`warning: ${target.permissionWarning}\n`);
  }

  if (target.tokenSource === "none") {
    report.reachable = null;
    if (ctx.format === "json" || ctx.format === "ndjson") {
      renderDocument(report, { format: ctx.format, write: ctx.io.out });
    } else {
      ctx.io.out(`Target        ${report.instance !== null ? `${report.instance} (${url})` : url}\n`);
      ctx.io.out(`Credential    none for this target\n`);
      ctx.io.out(`Caller        ${ctx.caller.context}\n`);
      renderProfiles(ctx, known);
      ctx.io.out("\nDiscovery works without credentials; data access does not.\n");
    }
    return ExitCode.NotAuthenticated;
  }

  try {
    const res = await target.http.request<unknown>({ method: "GET", path: "api/auth/currentUser" });
    const name = userName(res.body);
    // Distinguish "authenticated as anonymous" from "authenticated as a user" (AC-06.2). A 200 with
    // a null body is the anonymous case, and only happens on an app that configures
    // AuthLogic.AnonymousUser — see the note on the catch below.
    report.authenticated = name !== undefined;
    report.user = name ?? null;
    report.reachable = true;
    const app = appVersionFrom(res.headers);
    report.appVersion = app.version ?? null;
    report.appBuildTime = app.buildTime ?? null;
  } catch (err) {
    if (err instanceof Explained) throw err;
    // Only a TRANSPORT failure means the target is unreachable. A 403 proves the opposite: the
    // server answered. Reporting `reachable: false` next to "not authenticated: No authentication
    // information found!" sent a reader looking for a network problem that did not exist (#83).
    report.reachable = !(err instanceof TransportError);
    report.detail = err instanceof Error ? err.message : String(err);
  }

  if (ctx.format === "json" || ctx.format === "ndjson") {
    renderDocument(report, { format: ctx.format, write: ctx.io.out });
  } else {
    ctx.io.out(`Target        ${report.instance !== null ? `${report.instance} (${url})` : url}\n`);
    ctx.io.out(
      target.tokenSource === "environment"
        ? "Credential    SIGNUM_TOKEN (environment; not persisted, not rotated)\n"
        : stored?.credential.source === "app-grant"
          ? `Credential    stored (App Grant for '${stored.credential.clientId ?? DEFAULT_CLIENT_ID}', ${stored.credential.savedAt}` +
            `${stored.credential.refreshToken !== undefined ? ", renews itself" : ""})\n`
          : `Credential    stored (browser handoff, ${stored?.credential.savedAt ?? "unknown"})\n`,
    );
    if (stored?.credential.rotatedAt !== undefined) {
      ctx.io.out(`Rotated       ${stored.credential.rotatedAt}\n`);
    }
    ctx.io.out(
      report.authenticated
        ? `Identity      ${report.user}\n`
        : report.reachable === true
          ? `Identity      anonymous — the stored token is not being accepted\n`
          : `Identity      unknown (${report.detail})\n`,
    );
    if (report.appVersion !== null) {
      ctx.io.out(`App version   ${report.appVersion}${report.appBuildTime !== null ? ` (built ${report.appBuildTime})` : ""}\n`);
    }
    ctx.io.out(`Caller        ${ctx.caller.context}\n`);
    if (ctx.args.flags.verbose) {
      for (const s of ctx.caller.signals) ctx.io.out(`              · ${s}\n`);
    }
    renderProfiles(ctx, known);
    // The one credential is a single point of failure; say so (AC-12.13).
    if (stored?.credential.source !== "app-grant" || target.tokenSource === "environment") {
      ctx.io.err("\nThis token is the only credential for this application (no Signum.Rest, no password).\n");
    }
    if (target.tokenSource === "environment") {
      ctx.io.err(
        "SIGNUM_TOKEN is ambient: it is never written to disk, and a server-side rotation cannot\n" +
        "be saved back into it — refresh the variable when the value stops working.\n",
      );
    } else if (permissionsAreUnenforceable()) {
      // Where POSIX modes do not exist, say what actually protects the file rather than asserting
      // a 0600 guarantee the platform cannot give (#84).
      ctx.io.err(
        `On this platform the CLI cannot set or verify file permissions. ${stored?.path ?? "The credential"}\n` +
        "is protected by the access control list inherited from your user profile directory —\n" +
        "check it yourself if this machine has non-default ACLs or a roaming/redirected profile.\n",
      );
    }
  }

  return report.authenticated ? ExitCode.Ok : ExitCode.NotAuthenticated;
}

async function logout(ctx: Ctx): Promise<ExitCode> {
  // The named target, else the default one — the credential a bare command would have used.
  const targets = flag(ctx, "all") ? storedCredentialUrls(ctx.io.env) : ctx.target !== undefined ? [ctx.target] : [];

  // An App Grant (`login --web`) can be ended server-side: revoking its refresh token revokes the Grant.
  // Done before the credential is forgotten, and reported if it fails — the credential goes either way.
  let handoffRemoved = false;
  for (const url of targets) {
    const credential = loadCredential(url, ctx.io.env)?.credential;
    if (credential === undefined) continue;
    if (credential.source !== "app-grant" || credential.refreshToken === undefined) {
      handoffRemoved = true;
      continue;
    }
    const failure = await revokeGrant(url, credential.clientId ?? DEFAULT_CLIENT_ID, credential.refreshToken, ctx.args.flags.timeoutMs);
    if (failure === undefined) ctx.io.out(`Access of '${credential.clientId ?? DEFAULT_CLIENT_ID}' revoked in ${url}.\n`);
    else ctx.io.err(`warning: could not revoke the access in ${url} (${failure}); revoke the Grant in the application.\n`);
  }

  const removed = flag(ctx, "all")
    ? deleteAllCredentials(ctx.io.env)
    : targets.filter((url) => deleteCredential(url, ctx.io.env));
  if (removed.length === 0) ctx.io.out("No stored credential.\n");
  for (const url of removed) ctx.io.out(`Credential removed for ${url}.\n`);
  const remaining = storedCredentialUrls(ctx.io.env);
  if (remaining.length > 0) ctx.io.err(`Still stored: ${remaining.join(", ")}. Use --all to remove every one.\n`);
  if (handoffRemoved) {
    // Be honest: api/auth/logout clears a cookie and performs no token revocation (AC-07.2).
    ctx.io.err(
      "Note: this is local only. Signum does not revoke issued tokens, so the token remains\n" +
      "valid server-side until the user's password hash or state changes.\n",
    );
  }
  return ExitCode.Ok;
}

export async function runAuth(ctx: Ctx): Promise<ExitCode> {
  const sub = ctx.args.positionals[0]?.toLowerCase();
  switch (sub) {
    case "login":  return await login(ctx);
    case "status":
    case "whoami": return await status(ctx); // REQ-007 names both
    case "logout": return await logout(ctx);
    case "switch": return switchTarget(ctx);
    case undefined:
      throw new UsageError("`auth` needs a subcommand", { hint: "Run `signum auth --help`." });
    default:
      throw new UsageError(`unknown auth subcommand '${sub}'`, {
        hint: "Valid subcommands: login, status, switch, logout, whoami (same as status).",
      });
  }
}
