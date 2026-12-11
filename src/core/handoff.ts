/**
 * The browser token handoff instructions (AC-12.2), in one place.
 *
 * Shown by `auth login --token` and `auth status`, and by any command whose stored token stops working
 * (AC-12.11). The browser login (`auth login`, STORY-01) needs Signum.Authorization.AppGrants; the
 * handoff works against any Signum application. These never mention a password or API key.
 */

/**
 * The login command for a target, spelled the way the user named it: by instance when they used one,
 * so the hint can be pasted back as-is rather than with a URL they never typed.
 */
export function loginCommand(url?: string, instance?: string): string {
  return instance !== undefined ? `signum -i ${instance} auth login` : `signum auth login --url ${url ?? "<url>"}`;
}

export function handoffInstructions(url?: string, instance?: string): string {
  return handoffSteps(loginCommand(url, instance));
}

/** The handoff steps around a login command already worded for its target. */
export function handoffSteps(login: string): string {
  const token = `${login} --token`;
  return [
    "To obtain a token:",
    "  1. Sign in to the web application in your browser.",
    '  2. Open the browser console and run:  sessionStorage.getItem("authToken")',
    "  3. Pipe the value in:",
    `       ${token} < token.txt`,
    `       printf %s "$TOKEN" | ${token}`,
  ].join("\n");
}
