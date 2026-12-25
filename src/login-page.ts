import type { Response } from 'express';

/** Authorization request parameters the form has to carry through to its own submission. */
const CARRIED = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
];

const escape = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function renderLogin(
  res: Response,
  params: Record<string, unknown>,
  { redirectUri, access, failed }: { redirectUri: string; access: string; failed: boolean },
): void {
  const { host, origin } = new URL(redirectUri);
  const fields = CARRIED.flatMap((name) => {
    const value = params[name];
    return typeof value === 'string' ? [`<input type="hidden" name="${name}" value="${escape(value)}">`] : [];
  });

  res
    .status(failed ? 401 : 200)
    .set({
      // Browsers apply form-action to the redirect after submitting, so the destination is listed.
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${origin}; frame-ancestors 'none'; base-uri 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Connect to your mail</title>
<style>
  :root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif }
  body { max-width: 26rem; margin: 12vh auto; padding: 0 1.25rem }
  h1 { font-size: 1.4rem }
  label, input:not([type=hidden]), button { display: block; width: 100%; box-sizing: border-box; font: inherit }
  input, button { padding: .6rem; margin: .35rem 0 1rem }
  [role=alert] { color: light-dark(#b00020, #ff8a80) }
</style>
<h1>Give ${escape(host)} access to your mail?</h1>
<p>Access level: <strong>${escape(access)}</strong>. Continue only if you just started connecting this yourself. If someone sent you here, close this page.</p>
${failed ? '<p role="alert">That password is not right.</p>' : ''}
<form method="post" action="/authorize">
${fields.join('\n')}
<label for="password">Login password for this server</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button>Allow access</button>
</form>
</html>`);
}
