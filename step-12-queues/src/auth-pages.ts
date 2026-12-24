/**
 * Minimal, self-contained HTML pages for Better Auth MCP OAuth login (/login)
 * and consent (/consent). Both pages submit directly to Better Auth's built-in
 * JSON endpoints and preserve OAuth query parameters.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderLoginPage(queryString: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Stockroom MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 48px auto; padding: 0 16px; color: #111; }
    h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
    p.sub { color: #555; margin-top: 0; }
    form { display: grid; gap: 12px; margin-top: 20px; }
    label { display: grid; gap: 4px; font-size: 0.9rem; font-weight: 500; }
    input { padding: 10px; border: 1px solid #ccc; border-radius: 6px; font-size: 1rem; }
    button { padding: 10px 14px; border: 0; border-radius: 6px; background: #111; color: #fff; font-size: 1rem; cursor: pointer; }
    button.secondary { background: #e5e7eb; color: #111; }
    .err { color: #b91c1c; font-size: 0.9rem; min-height: 1.2em; }
  </style>
</head>
<body>
  <h1>Stockroom MCP Sign In</h1>
  <p class="sub">Sign in or create an account to connect your AI assistant.</p>
  <form id="auth-form">
    <label>Name (only for new accounts)
      <input id="name" type="text" placeholder="Komal" autocomplete="name" />
    </label>
    <label>Email
      <input id="email" type="email" required placeholder="you@company.com" autocomplete="email" />
    </label>
    <label>Password
      <input id="password" type="password" required minlength="8" autocomplete="current-password" />
    </label>
    <div id="error" class="err"></div>
    <button type="submit" id="signin-btn">Sign In</button>
    <button type="button" id="signup-btn" class="secondary">Create Account</button>
  </form>
  <script>
    const qs = ${JSON.stringify(queryString)};
    const nextUrl = new URLSearchParams(qs).get("next");
    const errEl = document.getElementById("error");
    async function submitAuth(endpoint, includeName) {
      errEl.textContent = "";
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      const name = document.getElementById("name").value.trim() || email.split("@")[0];
      const payload = includeName ? { email, password, name } : { email, password };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        errEl.textContent = data.message || "Authentication failed (" + res.status + ")";
        return;
      }
      // Resume the OAuth authorize flow, or go to a page such as an invitation.
      const nextPage = nextUrl || (qs ? "/api/auth/oauth2/authorize" + qs : "/");
      window.location.href = nextPage;
    }
    document.getElementById("auth-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submitAuth("/api/auth/sign-in/email", false);
    });
    document.getElementById("signup-btn").addEventListener("click", () => {
      submitAuth("/api/auth/sign-up/email", true);
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(searchParams: URLSearchParams): Response {
  const scope = escapeHtml(searchParams.get("scope") || "openid profile email");
  const clientId = escapeHtml(searchParams.get("client_id") || "MCP Client");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Client — Stockroom MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 440px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; }
    .actions { display: flex; gap: 10px; margin-top: 20px; }
    button { flex: 1; padding: 10px 14px; border: 0; border-radius: 6px; font-size: 1rem; cursor: pointer; }
    .allow { background: #111; color: #fff; }
    .deny { background: #e5e7eb; color: #111; }
    .err { color: #b91c1c; margin-top: 12px; font-size: 0.9rem; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize Stockroom MCP</h1>
    <p>Client: <code>${clientId}</code></p>
    <p>Requested scopes: <code>${scope}</code></p>
    <div id="error" class="err"></div>
    <div class="actions">
      <button class="allow" id="allow-btn">Allow</button>
      <button class="deny" id="deny-btn">Deny</button>
    </div>
  </div>
  <script>
    const errEl = document.getElementById("error");
    async function sendConsent(accept) {
      errEl.textContent = "";
      const oauthQuery = window.location.search.startsWith("?")
        ? window.location.search.slice(1)
        : window.location.search;
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errEl.textContent = data.error_description || data.message || "Consent request failed (" + res.status + ")";
        return;
      }
      const nextUrl = data.url || data.redirectURI;
      if (nextUrl) {
        window.location.href = nextUrl;
      }
    }
    document.getElementById("allow-btn").addEventListener("click", () => sendConsent(true));
    document.getElementById("deny-btn").addEventListener("click", () => sendConsent(false));
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderMessagePage(
  title: string,
  message: string,
  status = 200
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 520px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; }
    a { color: #111; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <p><a href="/">Back to Stockroom MCP</a></p>
  </div>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export interface AcceptInvitationPageInput {
  invitationId: string;
  organizationName: string;
  email: string;
  role: string;
  signedInEmail: string | null;
}

/**
 * The invitation acceptance page. Acceptance needs a signed-in browser session
 * (not the connector's OAuth token), so the invitee signs in with the invited
 * email and then clicks Accept here.
 */
export function renderAcceptInvitationPage(
  input: AcceptInvitationPageInput
): Response {
  const acceptPath = `/accept-invitation?id=${encodeURIComponent(input.invitationId)}`;
  const signInHref = `/login?next=${encodeURIComponent(acceptPath)}`;
  const signedIn = input.signedInEmail !== null;
  const matches =
    signedIn &&
    input.signedInEmail?.trim().toLowerCase() ===
      input.email.trim().toLowerCase();

  const action = !signedIn
    ? `<p><a href="${escapeHtml(signInHref)}">Sign in to accept this invitation</a></p>`
    : !matches
      ? `<p class="warn">You are signed in as <strong>${escapeHtml(
          input.signedInEmail ?? ""
        )}</strong>, but this invitation is for <strong>${escapeHtml(
          input.email
        )}</strong>. Sign in with the invited address to accept it.</p>
         <p><a href="${escapeHtml(signInHref)}">Sign in with a different account</a></p>`
      : `<form method="post" action="/accept-invitation">
           <input type="hidden" name="id" value="${escapeHtml(input.invitationId)}" />
           <button type="submit">Accept invitation</button>
         </form>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Accept invitation — Stockroom MCP</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 520px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; }
    .warn { color: #b91c1c; }
    button { margin-top: 12px; padding: 10px 14px; border: 0; border-radius: 6px; background: #111; color: #fff; font-size: 1rem; cursor: pointer; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Join ${escapeHtml(input.organizationName)}</h1>
    <p>Invitation for <code>${escapeHtml(input.email)}</code> with the
       <strong>${escapeHtml(input.role)}</strong> role.</p>
    ${action}
    <p style="color:#555;font-size:0.9rem;margin-top:20px;">
      This server sends no email. Acceptance is bound to the signed-in account
      whose email matches the invitation.
    </p>
  </div>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
