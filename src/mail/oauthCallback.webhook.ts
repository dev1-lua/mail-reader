import { LuaWebhook } from 'lua-cli';
import { exchangeCode } from './oauth';
import { saveConnection } from './connections';
import { makeGmailClient } from './gmail';

// Google OAuth redirect target. Its public URL must be set as GMAIL_REDIRECT_URI and added
// to the OAuth client's "Authorized redirect URIs". Receives a GET with ?code=&state=<userId>.
export const oauthCallbackWebhook = new LuaWebhook({
  name: 'gmail-oauth-callback',
  description: "Google OAuth redirect target; exchanges the auth code and stores the user's Gmail refresh token keyed by userId.",
  execute: async (event) => {
    // Direct GET would arrive in query, but Lua webhooks are POST-only, so the Cloudflare
    // bridge forwards Google's code+state in the POST body. Accept either.
    const code = String(event.body?.code || event.query?.code || '');
    const state = String(event.body?.state || event.query?.state || ''); // the Lua userId from the consent link
    if (!code || !state) return { ok: false, error: 'missing code or state' };
    try {
      const tok = await exchangeCode(code);
      if (!tok.refresh_token) {
        return { ok: false, error: 'no refresh_token returned (revoke prior access and retry)' };
      }
      let email = '';
      try {
        const client = await makeGmailClient(tok.refresh_token);
        email = await client.getProfileEmail();
      } catch {
        // profile lookup is best-effort
      }
      await saveConnection(state, tok.refresh_token, email);
      return { ok: true, message: `Gmail connected${email ? ` for ${email}` : ''}. Return to the chat and say "sync my email".` };
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 200) };
    }
  },
});
