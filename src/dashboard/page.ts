// The dashboard: one self-contained page served by the Worker (DESIGN: providers, trust, threads, approvals, plus the
// task controls). No framework, no third-party scripts. A fresh CSP nonce per response; framing is refused so the
// consent screen can't be clickjacked.
import { CSS } from "./style";
import APP_JS from "./app.js.txt";
import IDEAS_JS from "./ideas.js.txt";

export function dashboardResponse(): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Switchboard</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns=%27http%3A//www.w3.org/2000/svg%27%20viewBox=%270%200%2064%2064%27%3E%3Crect%20width=%2764%27%20height=%2764%27%20rx=%2714%27%20fill=%27%23070c11%27/%3E%3Cpath%20d=%27M32%2032%2016%2016M32%2032%2050%2022M32%2032%2040%2051%27%20stroke=%27%233fd0c9%27%20stroke-width=%275%27%20stroke-linecap=%27round%27/%3E%3Ccircle%20cx=%2732%27%20cy=%2732%27%20r=%2710%27%20fill=%27%233fd0c9%27/%3E%3Ccircle%20cx=%2716%27%20cy=%2716%27%20r=%276%27%20fill=%27%233fd0c9%27/%3E%3Ccircle%20cx=%2750%27%20cy=%2722%27%20r=%276%27%20fill=%27%233fd0c9%27/%3E%3Ccircle%20cx=%2740%27%20cy=%2751%27%20r=%276%27%20fill=%27%233fd0c9%27/%3E%3C/svg%3E"><meta name="referrer" content="no-referrer"><style nonce="${nonce}">${CSS}</style></head>
<body><div id="app" class="app"><p class="muted pad">Loading…</p></div><script nonce="${nonce}">${APP_JS}\n${IDEAS_JS}\nboot();</script></body></html>`;
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self' https://api.github.com; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "x-frame-options": "DENY", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "permissions-policy": "camera=(), microphone=(), geolocation=()",
  } });
}
