// One-time helper: mint a Gmail refresh token using the OAuth client already in .env.
// Run it yourself:  ! node scripts/get-gmail-token.mjs
// It opens a browser for consent, captures the code on a loopback port, exchanges it,
// and prints the refresh token to paste into .env as GMAIL_REFRESH_TOKEN.
//
// PREREQS in the Google Cloud project that owns GOOGLE_OAUTH_CLIENT_ID:
//   1. Gmail API enabled (APIs & Services -> Library -> Gmail API -> Enable).
//   2. This redirect URI added to the OAuth client's "Authorized redirect URIs":
//        http://localhost:53682/oauth2callback
//   3. Google Calendar API enabled (APIs & Services -> Library -> Google Calendar API -> Enable).
//   4. OAuth consent screen has scopes gmail.readonly + calendar.readonly and your email as a Test user.
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { exec } from "node:child_process";

const PORT = 53682;
const REDIRECT = `http://localhost:${PORT}/oauth2callback`;
// One token, both scopes — mail + calendar sync ride the same refresh token.
const SCOPE = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
].join(" ");

// minimal .env parser (no deps)
const env = {};
for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const CLIENT_ID = env.GOOGLE_OAUTH_CLIENT_ID;
const CLIENT_SECRET = env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Missing GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET in .env");
  process.exit(1);
}

const authUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?" +
  new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
  });

const server = http.createServer(async (req, res) => {
  if (!req.url.startsWith("/oauth2callback")) {
    res.writeHead(404).end();
    return;
  }
  const code = new URL(req.url, REDIRECT).searchParams.get("code");
  if (!code) {
    res.writeHead(400).end("No code");
    return;
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT,
        grant_type: "authorization_code",
      }),
    });
    const tok = await tokenRes.json();
    res.writeHead(200, { "Content-Type": "text/html" }).end(
      "<h2>Done — you can close this tab and return to the terminal.</h2>"
    );
    if (tok.refresh_token) {
      // Write straight into .env so the secret is never printed to the terminal/transcript.
      const envPath = new URL("../.env", import.meta.url);
      let txt = readFileSync(envPath, "utf8");
      if (/^GMAIL_REFRESH_TOKEN=.*$/m.test(txt)) {
        txt = txt.replace(/^GMAIL_REFRESH_TOKEN=.*$/m, `GMAIL_REFRESH_TOKEN=${tok.refresh_token}`);
      } else {
        txt = txt.replace(/\n*$/, "\n") + `GMAIL_REFRESH_TOKEN=${tok.refresh_token}\n`;
      }
      writeFileSync(envPath, txt);
      console.log("\n✅ SUCCESS — GMAIL_REFRESH_TOKEN written to .env (value not printed).");
      console.log("   Next: run  node scripts/push-sandbox-env.mjs\n");
    } else {
      console.error("\n⚠️ No refresh_token returned. Response was:\n", JSON.stringify(tok, null, 2));
      console.error("Tip: revoke prior access at https://myaccount.google.com/permissions and re-run (prompt=consent forces a fresh refresh token).");
    }
  } catch (e) {
    console.error("Token exchange failed:", e);
  } finally {
    server.close();
    setTimeout(() => process.exit(0), 200);
  }
});

server.listen(PORT, () => {
  console.log(`\nOpening Google consent in your browser...\nIf it doesn't open, paste this URL:\n\n${authUrl}\n`);
  exec(`open "${authUrl}"`);
});
