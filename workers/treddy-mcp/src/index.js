// Treddy MCP connector — public front (see ../wrangler.toml).
//
//   GET  /.well-known/oauth-protected-resource[/mcp]  RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   GET  /authorize          who is asking, and a button to sign in with Threads
//   GET  /connect?t=…        the same for adding a Threads account (one-time link)
//   GET  /threads/callback   back from Threads → treddy/oauth/threads-callback
//   POST /token              → treddy/oauth/token
//   POST /register           → treddy/oauth/register
//   POST /mcp                → treddy/mcp
//
// All decisions (clients, redirects, PKCE, tokens, caps) are made by the
// edge function; this Worker only routes, renders and adds headers.
//
// Users reach it at PUBLIC_ORIGIN (https://treddy.lyncil.com), a CloudFront
// distribution whose origin is this Worker's workers.dev address. Every address
// it hands out is built from PUBLIC_ORIGIN, since the request itself arrives on
// workers.dev. CloudFront adds the viewer's IP (x-treddy-viewer-ip) and
// RELAY_SECRET (x-treddy-relay-secret); the IP is believed only with the
// secret, and passed on to the function with it.

const SCOPE = "treddy";

/// Ties a trip to Threads and back to the browser that began it. The __Host-
/// prefix keeps any other lyncil.com page from setting it.
const LOGIN_COOKIE = "__Host-treddy_login";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
};

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}

function protectedResource(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Treddy",
  };
}

function authorizationServer(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE, "offline_access"],
    client_id_metadata_document_supported: true,
  };
}

/// The function issues access tokens as `tmcp_` + 43 base64url characters.
function hasAccessToken(request) {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return typeof token === "string" && /^tmcp_[A-Za-z0-9_-]{20,95}$/.test(token);
}

/// The same 401 the function sends, so clients start OAuth from it.
function unauthorized(origin) {
  return jsonResponse({ error: "invalid_token" }, 401, {
    "WWW-Authenticate":
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${SCOPE}"`,
  });
}

/// Forwards a request to a treddy route, keeping only the headers the
/// function reads.
/// The address the request came from: CloudFront's view of it when the request
/// carries the relay secret, otherwise the address Cloudflare saw.
function viewerIP(request, env) {
  const relayed = request.headers.get("x-treddy-viewer-ip");
  if (relayed && env.RELAY_SECRET && request.headers.get("x-treddy-relay-secret") === env.RELAY_SECRET) {
    return relayed;
  }
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

async function proxy(request, env, route, extraHeaders = {}) {
  const headers = new Headers();
  for (const name of ["authorization", "content-type", "accept", "mcp-protocol-version"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  const upstream = await fetch(`${env.FUNCTION_URL}/${route}`, {
    method: request.method,
    headers,
    body: request.method === "GET" ? undefined : await request.arrayBuffer(),
  });
  const out = new Headers(CORS);
  for (const name of ["content-type", "www-authenticate", "cache-control", "pragma"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// MARK: - Login page

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

const STYLE = `
  :root { color-scheme: dark; --bg: #07080d; --card: rgba(255,255,255,.06); --line: rgba(255,255,255,.12);
          --text: #f4f5f8; --muted: rgba(244,245,248,.62); --accent: #5A7AFF; --warn: #ffb547; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px;
         font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
         color: var(--text); background: radial-gradient(120% 80% at 50% 0%, #1a2250 0%, var(--bg) 60%); }
  main { width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--line);
         border-radius: 28px; padding: 28px 24px; backdrop-filter: blur(20px); }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p { margin: 0 0 14px; color: var(--muted); }
  .who { display: inline-flex; gap: 6px; align-items: center; font-size: 14px; padding: 4px 10px;
         border-radius: 999px; border: 1px solid var(--line); margin-bottom: 18px; }
  .verified { color: #7ee2a8; } .unverified { color: var(--warn); }
  .button { display: block; text-align: center; text-decoration: none; font-weight: 600; padding: 14px;
            border-radius: 999px; background: var(--text); color: #07080d; margin: 6px 0 10px; }
  .cancel { display: block; text-align: center; color: var(--muted); font-size: 14px; padding: 8px; }
  .note { font-size: 13px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); }
`;

function htmlPage(title, body, status = 200, headers = {}) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHTML(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      ...headers,
    },
  });
}

function errorPage(message, status = 400) {
  return htmlPage("Treddy", `<h1>That didn't work</h1><p>${escapeHTML(message)}</p>`, status);
}

/// Asks the function what to show; null when it can't be reached.
async function ask(env, route, body) {
  try {
    const response = await fetch(`${env.FUNCTION_URL}/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return await response.json();
  } catch {
    return null;
  }
}

function redirect(location, headers = {}) {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

/// Pages that answer everything but a sign-in the same way.
function otherwise(answer) {
  if (!answer) return errorPage("Treddy is unreachable right now. Try again in a minute.", 502);
  if (answer.page === "redirect") return redirect(answer.redirect);
  return errorPage(answer.error_description ?? "Something went wrong. Start again from the chat.");
}

function loginCookie(secret) {
  return { "Set-Cookie": `${LOGIN_COOKIE}=${secret}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax` };
}

const CLEAR_COOKIE = { "Set-Cookie": `${LOGIN_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax` };

async function authorize(env, url) {
  const answer = await ask(env, "oauth/authorize-start", Object.fromEntries(url.searchParams));
  if (answer?.page !== "signin") return otherwise(answer);
  const who = answer.verified_host
    ? `<span class="who verified">✓ ${escapeHTML(answer.client_name)} · ${escapeHTML(answer.verified_host)}</span>`
    : `<span class="who unverified">Unverified app “${escapeHTML(answer.client_name)}” · returns to ${escapeHTML(answer.redirect_host)}</span>`;
  return htmlPage("Connect to Treddy", `
    <h1>Connect to Treddy</h1>
    <p>This app will be able to read your Threads statistics and to read and change your voices, account briefs and planned posts, for every account in Treddy. It can't post to Threads.</p>
    ${who}
    <a class="button" href="${escapeHTML(answer.threads_url)}">Continue with Threads</a>
    <a class="cancel" href="${escapeHTML(answer.cancel_url)}">Cancel</a>
    <p class="note">Sign in with an account that is already in Treddy. Didn't start this yourself just now? Close this page.</p>`,
    200, loginCookie(answer.browser_secret));
}

async function connect(env, url) {
  const answer = await ask(env, "connect/start", { token: url.searchParams.get("t") });
  if (answer?.page !== "connect") return otherwise(answer);
  return htmlPage("Add a Threads account", `
    <h1>Add a Threads account</h1>
    <p>Threads signs in whichever account this browser is using. To add a different one, switch to it on threads.com first, then continue.</p>
    <a class="button" href="${escapeHTML(answer.threads_url)}">Continue with Threads</a>
    <p class="note">Treddy reads the account's posts and statistics. It can't post. Only continue if you asked for this link in your own chat.</p>`,
    200, loginCookie(answer.browser_secret));
}

async function threadsCallback(request, env, url) {
  const cookie = (request.headers.get("cookie") ?? "").split(/;\s*/)
    .find((entry) => entry.startsWith(`${LOGIN_COOKIE}=`))?.slice(LOGIN_COOKIE.length + 1);
  const answer = await ask(env, "oauth/threads-callback", {
    state: url.searchParams.get("state"),
    code: url.searchParams.get("code"),
    browser_secret: cookie,
  });
  if (answer?.page === "redirect") return redirect(answer.redirect, CLEAR_COOKIE);
  if (answer?.page !== "connected") return otherwise(answer);
  return htmlPage("Connected", `
    <h1>@${escapeHTML(answer.username)} is connected</h1>
    <p>You can close this page and go back to the chat.</p>`, 200, CLEAR_COOKIE);
}

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    const origin = (env.PUBLIC_ORIGIN || url.origin).replace(/\/+$/, "");
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (request.method === "GET") {
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        return jsonResponse(protectedResource(origin), 200, { "Cache-Control": "max-age=3600" });
      }
      if (path === "/.well-known/oauth-authorization-server") {
        return jsonResponse(authorizationServer(origin), 200, { "Cache-Control": "max-age=3600" });
      }
      if (path === "/authorize") return authorize(env, url);
      if (path === "/connect") return connect(env, url);
      if (path === "/threads/callback") return threadsCallback(request, env, url);
      if (path === "/") {
        return new Response(`Treddy MCP connector. Add ${origin}/mcp as a custom connector in Claude or ChatGPT.\n`, {
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }

    if (request.method === "POST") {
      if (path === "/mcp") {
        // Only something shaped like an access token is worth a function
        // run: scanners and clients before OAuth get their 401 here.
        return hasAccessToken(request) ? proxy(request, env, "mcp") : unauthorized(origin);
      }
      if (path === "/token") return proxy(request, env, "oauth/token");
      if (path === "/register") {
        return proxy(request, env, "oauth/register", {
          "x-treddy-client-ip": viewerIP(request, env),
          ...(env.RELAY_SECRET ? { "x-treddy-relay-secret": env.RELAY_SECRET } : {}),
        });
      }
    }

    if (path === "/mcp") {
      // No server-initiated stream and no sessions: Streamable HTTP says 405.
      return new Response(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
    }
    return jsonResponse({ error: "Not found" }, 404);
  },
};
