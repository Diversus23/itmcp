/**
 * Политика адресов возврата OAuth2 (redirect_uri).
 *
 * Клиенты регистрируются динамически и без проверки, поэтому `redirect_uri`
 * присылает кто угодно. Без политики ссылка на настоящую страницу входа
 * прокси с `redirect_uri` атакующего отдавала бы ему authorization code
 * сотрудника, а вместе с ним — токены на учётку 1С (PKCE не мешает: challenge
 * выбирает тот же атакующий).
 *
 * Разрешены:
 *   - loopback (`localhost`, `127.0.0.1`, `[::1]`) с любым портом и путём —
 *     так возвращают код Claude Code, Codex, Cursor и другие локальные клиенты
 *     (RFC 8252 §7.3): чужой компьютер этот адрес не слушает;
 *   - https на доменах встроенного списка известных клиентов, на домене самого
 *     прокси и на доменах из `MCP_OAUTH2_ALLOWED_REDIRECTS`;
 *   - собственные схемы приложений (`cursor:`, `vscode:`) из встроенного списка
 *     и из настройки.
 */

/** Домены известных MCP-клиентов с веб-авторизацией (только https). */
export const BUILTIN_REDIRECT_HOSTS: readonly string[] = [
  "claude.ai",
  "claude.com",
  "chatgpt.com",
  "chat.openai.com",
  "vscode.dev",
  "insiders.vscode.dev",
];

/** Собственные схемы десктопных клиентов. */
export const BUILTIN_REDIRECT_SCHEMES: readonly string[] = [
  "cursor:",
  "vscode:",
  "vscode-insiders:",
  "windsurf:",
];

/** Схемы, которые нельзя разрешить даже настройкой: исполняют код или читают файлы. */
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface RedirectPolicy {
  /** Разрешён ли адрес возврата. */
  allows(redirectUri: string): boolean;
  /** Шаблоны настройки, которые не разбираются как домен и не совпадут ни с чем. */
  invalidPatterns: string[];
}

/**
 * Шаблон домена из настройки в форму `URL.hostname`: нижний регистр, punycode,
 * без схемы, пути, порта и точки в конце. `*.домен` — с сохранением звёздочки.
 * undefined — шаблон не разбирается.
 */
function normalizeHostPattern(raw: string): string | undefined {
  const wildcard = raw.startsWith("*.");
  const rest = wildcard ? raw.slice(2) : raw;
  if (!rest) return undefined;
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rest) ? rest : `https://${rest}`).hostname;
  } catch {
    return undefined;
  }
  host = host.replace(/\.$/, "");
  if (!host) return undefined;
  return wildcard ? `*.${host}` : host;
}

/** Хост для сообщения и лога: без пути, параметров и userinfo. */
export function redirectHostForLog(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host ? `${url.protocol}//${url.host}` : url.protocol;
  } catch {
    return "(некорректный URL)";
  }
}

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".corp.example"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

/**
 * Политика по настройке: `extra` — значения `MCP_OAUTH2_ALLOWED_REDIRECTS`,
 * `publicUrl` — `MCP_PUBLIC_URL` (домен самого прокси разрешён всегда).
 */
export function createRedirectPolicy(extra: readonly string[], publicUrl?: string): RedirectPolicy {
  const entries = extra.map((e) => e.trim().toLowerCase()).filter(Boolean);
  const allowAny = entries.includes("*");
  const schemes = new Set([
    ...BUILTIN_REDIRECT_SCHEMES,
    ...entries.filter((e) => e.endsWith(":") && !FORBIDDEN_SCHEMES.has(e)),
  ]);
  const hosts: string[] = [...BUILTIN_REDIRECT_HOSTS];
  const invalidPatterns: string[] = [];
  for (const entry of entries) {
    if (entry === "*" || /^[a-z][a-z0-9+.-]*:$/.test(entry)) continue; // «всё» и схемы
    const host = normalizeHostPattern(entry);
    if (host) hosts.push(host);
    else invalidPatterns.push(extra.find((e) => e.trim().toLowerCase() === entry) ?? entry);
  }
  if (publicUrl) {
    try {
      hosts.push(new URL(publicUrl).hostname.toLowerCase());
    } catch {
      // некорректный publicUrl не добавляет домен
    }
  }

  return {
    invalidPatterns,
    allows(redirectUri: string): boolean {
      let url: URL;
      try {
        url = new URL(redirectUri);
      } catch {
        return false;
      }
      const scheme = url.protocol.toLowerCase();
      if (FORBIDDEN_SCHEMES.has(scheme)) return false;
      // Фрагмент запрещён RFC 6749 §3.1.2; userinfo — способ замаскировать хост
      if (url.hash || url.username || url.password) return false;
      if (allowAny) return true;

      if (scheme === "http:" || scheme === "https:") {
        const host = url.hostname.toLowerCase();
        if (LOOPBACK_HOSTS.has(host)) return true;
        if (scheme !== "https:") return false;
        return hosts.some((pattern) => hostMatches(host, pattern));
      }
      return schemes.has(scheme);
    },
  };
}

/**
 * Адрес возврата с параметрами ответа: к собственной query-строке
 * `redirect_uri` дописываются `code` и `state`, а не вторая `?`.
 */
export function buildRedirectUrl(redirectUri: string, params: Record<string, string>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
