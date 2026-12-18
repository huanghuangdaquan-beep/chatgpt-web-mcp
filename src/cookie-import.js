// Cookie import helper for the dedicated ChatGPT browser profile.
//
// Lets users sign the dedicated profile in without typing credentials:
// copy the cookie header from DevTools / a cURL command (or export cookies
// as JSON / Netscape cookies.txt) and run:
//   chatgpt-web-mcp login --cookies <file>
// Cookies are injected into the running dedicated Chrome over CDP.

const CHATGPT_DOMAIN_SUFFIXES = ["chatgpt.com", "openai.com", "oaistatic.com", "oaiusercontent.com"];

function normalizeSameSite(value) {
  const s = String(value || "").trim().toLowerCase();
  if (s === "strict") return "Strict";
  if (s === "no_restriction" || s === "none") return "None";
  if (s === "unspecified" || s === "") return "Lax";
  if (s === "lax") return "Lax";
  return "Lax";
}

function normalizeCookie(item, defaultDomain = ".chatgpt.com") {
  if (!item || typeof item !== "object") return null;
  const name = String(item.name || "").trim();
  const value = item.value === undefined || item.value === null ? "" : String(item.value);
  if (!name) return null;
  let domain = String(item.domain || defaultDomain).trim();
  if (!domain.startsWith(".")) domain = `.${domain}`;
  const cookie = {
    name,
    value,
    domain,
    path: String(item.path || "/"),
    secure: item.secure === undefined ? true : Boolean(item.secure),
    httpOnly: item.httpOnly === undefined ? Boolean(item.http_only) : Boolean(item.httpOnly),
    sameSite: normalizeSameSite(item.sameSite ?? item.same_site),
  };
  const expires = item.expires ?? item.expirationDate ?? item.expiration_date;
  if (expires !== undefined && expires !== null) {
    const num = Number(expires);
    if (Number.isFinite(num) && num > 0) cookie.expires = num;
  }
  return cookie;
}

function domainMatchesChatGPT(domain) {
  const d = String(domain || "").replace(/^\./, "").toLowerCase();
  return CHATGPT_DOMAIN_SUFFIXES.some((suffix) => d === suffix || d.endsWith(`.${suffix}`));
}

function parseCookieHeaderString(headerText) {
  const cookies = [];
  for (const part of String(headerText || "").split(";")) {
    const piece = part.trim();
    if (!piece) continue;
    const eq = piece.indexOf("=");
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    let value = piece.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep raw value */
    }
    if (name) cookies.push({ name, value });
  }
  return cookies;
}

function extractFromCurl(text) {
  const patterns = [
    /(?:-H|--header)\s+(['"])cookie:\s*([^'"]+)\1/i,
    /(?:-b|--cookie)\s+(['"])([^'"]+)\1/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && match[2]) return match[2];
  }
  return null;
}

function parseNetscape(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const cols = line.split("\t");
    if (cols.length < 7) continue;
    const [domain, , cookiePath, secure, expires, name, ...rest] = cols;
    out.push({
      name,
      value: rest.join("\t"),
      domain,
      path: cookiePath || "/",
      secure: String(secure).toUpperCase() === "TRUE",
      httpOnly,
      expires: Number(expires) > 0 ? Number(expires) : undefined,
    });
  }
  return out;
}

/**
 * Parse text in any of these formats: raw `Cookie:` header, cURL command,
 * JSON array/object (browser extension export), Netscape cookies.txt.
 * @returns {Array<object>} normalized cookies for the dedicated profile
 */
export function parseCookieInput(text, { defaultDomain = ".chatgpt.com" } = {}) {
  const raw = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!raw) return [];

  let candidates = [];
  let explicitDomains = true;

  if (raw.startsWith("[") || raw.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) {
      candidates = parsed;
    } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.cookies)) {
      candidates = parsed.cookies;
    } else if (parsed && typeof parsed === "object") {
      // plain { name: value } map
      candidates = Object.entries(parsed).map(([name, value]) => ({ name, value }));
      explicitDomains = false;
    }
  } else if (/^curl\s/i.test(raw) || /\s-c\s|\.\s|(?:^|\s)-H\s/.test(raw) && /cookie/i.test(raw)) {
    const cookieHeader = extractFromCurl(raw);
    candidates = cookieHeader ? parseCookieHeaderString(cookieHeader) : [];
    explicitDomains = false;
  } else if (raw.includes("\t") && raw.split(/\r?\n/).some((l) => l.split("\t").length >= 7)) {
    candidates = parseNetscape(raw);
  } else {
    candidates = parseCookieHeaderString(raw);
    explicitDomains = false;
  }

  let normalized = candidates
    .map((item) => normalizeCookie(item, defaultDomain))
    .filter(Boolean);

  if (explicitDomains) {
    // Keep only cookies relevant to ChatGPT / OpenAI auth.
    const relevant = normalized.filter((c) => domainMatchesChatGPT(c.domain));
    // If user exported the whole browser jar, silently drop unrelated cookies.
    normalized = relevant.length ? relevant : normalized.map((c) => ({ ...c, domain: defaultDomain }));
  } else {
    // Cookies from a cookie header came from chatgpt.com in practice.  Keep
    // __Secure/__Host prefixed auth cookies on .chatgpt.com and assign the rest.
    normalized = normalized.map((c) => ({
      ...c,
      domain: /(__Secure|__Host)/.test(c.name) || !/^\./.test(c.domain) ? defaultDomain : c.domain,
    }));
  }

  return normalized;
}

/**
 * Inject parsed cookies into the dedicated browser (via CDP context.addCookies).
 * @returns {Promise<{imported:number, names:string[]}>}
 */
export async function importCookiesToBrowser(browser, cookies) {
  if (!cookies?.length) return { imported: 0, names: [] };
  const page = await browser.page();
  const context = page.context();
  await context.addCookies(cookies);
  return { imported: cookies.length, names: cookies.map((c) => c.name) };
}