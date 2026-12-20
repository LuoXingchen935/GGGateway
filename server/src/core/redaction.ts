const HEADERS = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-goog-api-key|x-gg-tunnel-origin';
const SENSITIVE_COOKIES = "SID(?:CC|TS|RTS)?|HSID|SSID|LSID|APISID|SAPISID|__Secure-(?:[13]P)?(?:APISID|SID(?:CC|TS|RTS)?)";

const patterns: RegExp[] = [
  new RegExp(`("(?:${HEADERS})"[ \\t]*:[ \\t]*")(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])*(?=")`, 'gi'),
  new RegExp(`(?<![\\w-])((?:${HEADERS})[ \\t]*:[ \\t]*)[^\\r\\n]+`, 'gim'),
  new RegExp(`(?<![\\w-])((?:${SENSITIVE_COOKIES})[ \\t]*=[ \\t]*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^;\\s"',\\]}]+)`, 'gi'),
  new RegExp(`("name"\\s*:\\s*"(?:${SENSITIVE_COOKIES})"[^{}]{0,256}?"value"\\s*:\\s*")(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])*(?=")`, 'gi'),
  new RegExp(`("name"\\s*:\\s*"(?:${SENSITIVE_COOKIES})"[^{}]{0,256}?"value"\\s*:\\s*")(?![^"\\r\\n]*")[^"\\r\\n]+`, 'gi'),
  new RegExp(`(?<![\\w-])((?:Bearer|SAPISID(?:[13]P)?HASH)[ \\t]+)(?:<[^<>\\s]+>|[A-Za-z0-9._~+/=-]+)`, 'gi'),
  new RegExp(`([?&](?:amp;)?key=)[^&#\\s"'<>\\\\\\]}]+`, 'gi'),
  new RegExp(`((?:--token|service\\s+install)[ \\t]+)(?:eyJ[A-Za-z0-9+/_-]{16,}={0,2})`, 'gi'),
  new RegExp(`()(?<![A-Za-z0-9+/_-])eyJ(?:h|0|z)Ijoi[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_-])`, 'g'),
];

const reverseJsonCookiePattern = new RegExp(
  `("value"\\s*:\\s*")(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])*("[^{}]{0,256}?"name"\\s*:\\s*"(?:${SENSITIVE_COOKIES})")`,
  'gi',
);

const cookieLikePattern = new RegExp(
  `(?:(?<![\\w-])(?:${SENSITIVE_COOKIES})\\s*=|"name"\\s*:\\s*"(?:${SENSITIVE_COOKIES})"|(?:^|\\s)cookie\\s*:\\s*[^;\\r\\n]+=|"domain"\\s*:\\s*"[^"]*google\\.com"|"expirationDate"\\s*:|"httpOnly"\\s*:\\s*(?:true|false)|"sameSite"\\s*:\\s*"|(?:^|\\s)\\.?google\\.com\\s+(?:TRUE|FALSE)\\s+/)`,
  'i',
);

export const DiagnosticRedaction = {
  sanitize(text: string): string {
    let redacted = text;
    for (const pattern of patterns) {
      redacted = redacted.replace(pattern, (_match, group: string) => `${group}<redacted>`);
    }
    return redacted.replace(reverseJsonCookiePattern, (_match, head: string, tail: string) => `${head}<redacted>${tail}`);
  },

  looksLikeCookie(text: string): boolean {
    return cookieLikePattern.test(text);
  },

  sanitizeAccountLabel(text: string): string {
    return text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 80);
  },
};
