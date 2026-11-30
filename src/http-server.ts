/**
 * HTTP-сервер с поддержкой Streamable HTTP и OAuth2 для MCP.
 *
 * Транспорт: StreamableHTTPServerTransport из @modelcontextprotocol/sdk v1.
 * При миграции на SDK v2 заменить на NodeStreamableHTTPServerTransport
 * из @modelcontextprotocol/node (см. docs/migration.md в SDK).
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMCPProxyServer, onecSessionOptions, prefetchInstructions } from "./mcp-proxy.js";
import { OneCClient, OneCHttpError, OneCRequestError, formatOneCError } from "./onec-client.js";
import { AuthRateLimiter, OAuth2Service, OAuth2Store } from "./auth/index.js";
import {
  buildRedirectUrl,
  createRedirectPolicy,
  redirectHostForLog,
} from "./auth/redirect-policy.js";
import type { Config } from "./config.js";
import { createLogger, formatError, sanitizeForLog, shortSessionId } from "./logger.js";

const logger = createLogger("http-server");

// --- Константы ---

const SESSION_CLEANUP_INTERVAL_MS = 60 * 1000; // максимальный интервал проверки TTL

const OAUTH2_SNAPSHOT_INTERVAL_MS = 30_000; // периодическая запись OAuth2-снапшота

/**
 * Сколько остановка ждёт завершения сеансов 1С (IBSession: finish). Клиент
 * сначала дожидается запросов в полёте (до MCP_ONEC_TIMEOUT), а Docker убивает
 * процесс через 10 с после SIGTERM: ждём ограниченно, остальное истечёт само.
 */
const CLIENT_CLOSE_WAIT_MS = 5_000;

const CRED_CACHE_TTL_MS = 10_000; // успешный health-check / auth-failure
const CRED_CACHE_CONNECTION_ERROR_TTL_MS = 2_000; // короткий TTL для сетевых ошибок
const CRED_CACHE_MAX_SIZE = 1024; // жёсткий лимит на число записей в кэше

// --- Типы ---

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActivity: number;
  /** Открытые HTTP-ответы (SSE-стримы и длинные POST); пока > 0 — сессия активна. */
  activeStreams: number;
  /**
   * Владелец сессии — ключ учётки 1С, под которой она создана (HMAC от
   * login:password). Сессия обслуживает только запросы с токеном этой же учётки:
   * иначе запрос одного пользователя ушёл бы в 1С под учёткой другого.
   */
  ownerKey: Buffer;
  /** Логин владельца — только для логов. */
  ownerLogin: string;
  createdAt: number;
  /** Обслуженные HTTP-запросы владельца — для лога закрытия. */
  requests: number;
}

/** Почему закрыта MCP-сессия — для лога. */
type SessionCloseReason = "ttl" | "evicted" | "delete" | "transport" | "shutdown";

/** Учётка 1С, от имени которой пришёл запрос, в виде ключа владельца сессии. */
interface RequestOwner {
  key: Buffer;
  login: string;
}

/**
 * Расширение Express Request: bearer-middleware прикрепляет креденшилы
 * 1С к запросу для последующего использования в /mcp обработчике.
 */
declare module "express-serve-static-core" {
  interface Request {
    onecLogin?: string;
    onecPassword?: string;
  }
}

// --- Утилиты ---

function getPublicUrl(config: Config, req: Request): string {
  if (config.publicUrl) return config.publicUrl.replace(/\/+$/, "");
  const proto = req.protocol;
  const host = req.get("host") ?? `${config.host}:${config.port}`;
  return `${proto}://${host}`;
}

/**
 * Результат валидации креденшилов.
 */
interface CredentialValidationResult {
  valid: boolean;
  error?: "auth" | "connection";
  details?: string;
  /** Вероятная причина и что проверить (только для error === "connection") */
  hint?: string;
}

/** Текст сбоя для пользователя: сводка и подсказка одной строкой. */
function describeFailure(result: CredentialValidationResult): string {
  return [result.details, result.hint].filter(Boolean).join(". ");
}

/**
 * Ключ учётки 1С: HMAC-SHA256(login + ":" + password) с разовой солью на время
 * жизни процесса. Пароль в чистом виде в мапах не хранится и из ключа не
 * восстанавливается. Это идентификатор, а не хранилище паролей: KDF не нужен.
 */
function createCredentialHasher(): (login: string, password: string) => Buffer {
  // Соль живёт только в памяти процесса и не персистится.
  const salt = randomBytes(32);
  return (login, password) => createHmac("sha256", salt).update(`${login}:${password}`).digest();
}

/** Путь запроса без percent-кодирования: `/%6Dcp` → `/mcp`. */
function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Защищён ли путь токеном: `/mcp` в любом регистре и кодировке, с подпутями. */
export function isMcpPath(path: string): boolean {
  return decodedPath(path).toLowerCase().startsWith("/mcp");
}

/** Метод JSON-RPC из тела запроса — для лога. */
function rpcMethodOf(body: unknown): string {
  if (Array.isArray(body)) return "batch";
  const method = (body as { method?: unknown } | undefined)?.method;
  return typeof method === "string" ? sanitizeForLog(method, 80) : "-";
}

/**
 * Валидация креденшилов через health-check 1С (используя OneCClient).
 *
 * Различает ошибку авторизации (HTTP 401/403) от ошибки подключения
 * (таймаут, DNS, сеть), чтобы не вводить пользователя в заблуждение.
 */
async function validateOneCCredentials(
  config: Config,
  username: string,
  password: string,
): Promise<CredentialValidationResult> {
  const client = new OneCClient(
    config.onecUrl,
    username,
    password,
    config.onecServiceRoot,
    config.onecTimeout,
    onecSessionOptions(config),
  );
  try {
    await client.checkHealth();
    return { valid: true };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);

    // HTTP 401/403 — ошибка авторизации. Решаем по коду статуса, а не по
    // тексту: в сообщении теперь есть фрагмент тела ответа 1С
    if (e instanceof OneCHttpError && (e.statusCode === 401 || e.statusCode === 403)) {
      // Неудачный вход с IP и ручкой пишет вызывающий обработчик (WARNING)
      logger.debug(`Ошибка авторизации 1С для пользователя ${sanitizeForLog(username)}: ${msg}`);
      return { valid: false, error: "auth", details: msg };
    }

    // Всё остальное — проблема подключения. Наружу уходит краткая сводка, полные
    // подробности (путь, URL веб-сервера) клиент 1С уже записал в лог
    logger.error(`Ошибка подключения к 1С при валидации: ${msg}`);
    const hint = e instanceof OneCRequestError ? e.hint : undefined;
    return { valid: false, error: "connection", details: msg, hint };
  } finally {
    await client.close();
  }
}

/**
 * Создает функцию валидации с кэшем результатов на уровне процесса.
 * Снижает шторм health-check'ов при параллельных OAuth-запросах от
 * клиента и при ретраях после кратковременной недоступности 1С.
 *
 * Ключ кэша = HMAC-SHA256(login + ":" + password) с разовой солью на время
 * жизни процесса — пароль в чистом виде в мапе не хранится и не может быть
 * восстановлен из ключа даже при дампе памяти. Это идентификатор кэша, а не
 * хранилище паролей: KDF здесь не нужен (и убил бы смысл кэша).
 *
 * Лимит размера: lazy cleanup протухших записей + жёсткий FIFO-кап.
 * Map в JavaScript сохраняет порядок вставки, так что при превышении
 * лимита удаляются самые старые ключи (даже если ещё не истекли).
 */
function createCachedValidator(config: Config) {
  const cache = new Map<string, { result: CredentialValidationResult; exp: number }>();
  const credentialKey = createCredentialHasher();

  return async (username: string, password: string): Promise<CredentialValidationResult> => {
    const key = credentialKey(username, password).toString("hex");
    const now = Date.now();
    const cached = cache.get(key);

    if (cached && cached.exp > now) {
      // Поднимаем запись в конец Map (LRU-семантика для FIFO-cap)
      cache.delete(key);
      cache.set(key, cached);
      return cached.result;
    }

    const result = await validateOneCCredentials(config, username, password);

    // Connection-ошибки кэшируем на короткий промежуток, чтобы не плодить
    // запросы к недоступной 1С. Auth-ошибки и успех — на полный TTL.
    const ttl =
      result.error === "connection" ? CRED_CACHE_CONNECTION_ERROR_TTL_MS : CRED_CACHE_TTL_MS;
    cache.set(key, { result, exp: now + ttl });

    // Lazy cleanup протухших записей
    for (const [k, v] of cache) {
      if (v.exp <= now) cache.delete(k);
    }

    // Жёсткий FIFO-cap: если после очистки записей всё равно слишком
    // много — удаляем самые старые
    while (cache.size > CRED_CACHE_MAX_SIZE) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }

    return result;
  };
}

// --- HTML-страницы (login / errors) ---

/**
 * HTML-экранирование пользовательского текста.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Базовая палитра (синхронизирована с web/task/style.css и web/shared/markdown-content.css).
 */
const PAGE_STYLES = `
  :root {
    --accent: #08a652;
    --accent-hover: #067341;
    --accent-bg: #ebfee8;
    --text: #212529;
    --text-muted: #6c757d;
    --border: #dee2e6;
    --surface: #ffffff;
    --surface-alt: #f8f9fa;
    --danger-bg: #f8d7da;
    --danger-text: #721c24;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    background: var(--surface-alt);
    color: var(--text);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .card {
    width: 100%;
    max-width: 400px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 32px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
  }
  .card--wide { max-width: 520px; }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 20px;
    color: var(--accent);
    font-weight: 600;
    font-size: 14px;
    letter-spacing: 0.3px;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--accent);
  }
  h1 {
    margin: 0 0 8px;
    font-size: 22px;
    font-weight: 600;
    color: var(--text);
  }
  .subtitle {
    margin: 0 0 24px;
    color: var(--text-muted);
    font-size: 14px;
  }
  form { display: flex; flex-direction: column; gap: 14px; }
  label {
    display: block;
    font-size: 13px;
    color: var(--text-muted);
    margin-bottom: 6px;
  }
  input {
    width: 100%;
    padding: 10px 12px;
    font-size: 14px;
    color: var(--text);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  input:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-bg);
  }
  button {
    margin-top: 8px;
    padding: 11px 16px;
    font-size: 14px;
    font-weight: 600;
    color: #fff;
    background: var(--accent);
    border: none;
    border-radius: 6px;
    cursor: pointer;
    transition: background 0.15s;
  }
  button:hover { background: var(--accent-hover); }
  button:active { transform: translateY(1px); }
  .footer {
    margin-top: 28px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--text-muted);
    text-align: center;
  }
  .alert {
    padding: 12px 14px;
    border-radius: 6px;
    font-size: 14px;
    background: var(--danger-bg);
    color: var(--danger-text);
    margin-bottom: 16px;
  }
  pre {
    background: var(--surface-alt);
    border: 1px solid var(--border);
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 12px;
    color: var(--text);
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .back-link {
    display: inline-block;
    margin-top: 16px;
    color: var(--accent);
    text-decoration: none;
    font-size: 14px;
    font-weight: 500;
  }
  .back-link:hover { color: var(--accent-hover); text-decoration: underline; }
`.trim();

function renderLoginPage(qs: string, config: Config, returnTo: string): string {
  const serverName = escapeHtml(config.serverName);
  const safeReturnTo = escapeHtml(returnTo);
  const serverVersion = escapeHtml(config.serverVersion);
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Вход в 1С — ${serverName}</title>
  <style>${PAGE_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand"><span class="brand-dot"></span>1C MCP</div>
    <h1>Вход в 1С</h1>
    <p class="subtitle">Укажите учетные данные пользователя 1С. После входа вы вернётесь в: <strong>${safeReturnTo}</strong></p>
    <form method="post" action="/authorize?${qs}" autocomplete="on">
      <div>
        <label for="username">Логин</label>
        <input type="text" id="username" name="username" required autofocus autocomplete="username">
      </div>
      <div>
        <label for="password">Пароль</label>
        <input type="password" id="password" name="password" autocomplete="current-password">
      </div>
      <button type="submit">Войти</button>
    </form>
    <div class="footer">${serverName} · v${serverVersion}</div>
  </main>
</body>
</html>`;
}

function renderErrorPage(title: string, message: string, config: Config, details?: string): string {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeDetails = details ? escapeHtml(details) : "";
  const serverName = escapeHtml(config.serverName);
  const serverVersion = escapeHtml(config.serverVersion);
  const detailsBlock = safeDetails ? `<pre>${safeDetails}</pre>` : "";
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} — ${serverName}</title>
  <style>${PAGE_STYLES}</style>
</head>
<body>
  <main class="card card--wide">
    <div class="brand"><span class="brand-dot"></span>1C MCP</div>
    <h1>${safeTitle}</h1>
    <div class="alert">${safeMessage}</div>
    ${detailsBlock}
    <a class="back-link" href="javascript:history.back()">&#8592; Вернуться назад</a>
    <div class="footer">${serverName} · v${serverVersion}</div>
  </main>
</body>
</html>`;
}

// --- Bearer-токен middleware ---

function createBearerMiddleware(config: Config, oauth2Service: OAuth2Service | null) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (config.authMode !== "oauth2") {
      next();
      return;
    }

    // Маршруты Express по умолчанию не различают регистр, а путь может прийти
    // percent-кодированным: сравниваем без учёта регистра и кодирования, иначе
    // POST /MCP проходил мимо проверки токена прямо в обработчик /mcp
    if (!isMcpPath(req.path)) {
      next();
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer error="invalid_token"')
        .json({ error: "invalid_token" });
      return;
    }

    const token = authHeader.slice(7);
    const creds = oauth2Service?.validateAccessToken(token);

    if (!creds) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer error="invalid_token"')
        .json({ error: "invalid_token" });
      return;
    }

    // Прикрепляем креденшилы к запросу (типизировано через declare module)
    req.onecLogin = creds.login;
    req.onecPassword = creds.password;
    next();
  };
}

// --- Основной HTTP-сервер ---

/**
 * Экземпляр приложения: express app + освобождение ресурсов (таймеры,
 * сессии, снапшот OAuth2). Выделен из runHttpServer для тестируемости.
 */
export interface HttpAppHandle {
  app: express.Express;
  dispose: () => Promise<void>;
}

export async function createHttpApp(config: Config): Promise<HttpAppHandle> {
  // Состояние сервера — инкапсулировано в функции
  const sessions = new Map<string, SessionEntry>();
  /** Закрывающиеся клиенты 1С: dispose ждёт завершения их сеансов 1С (finish). */
  const clientClosings = new Set<Promise<void>>();
  const trackClientClosing = (closing: Promise<void>): void => {
    const tracked = closing.catch(() => {}).finally(() => clientClosings.delete(tracked));
    clientClosings.add(tracked);
  };

  /**
   * Регистрирует HTTP-ответ как активность сессии на всё время его жизни.
   * Пока ответ открыт (SSE-стрим, длинный tool call) — сессия не истекает;
   * при закрытии активность обновляется, и TTL отсчитывается заново.
   */
  function trackResponse(entry: SessionEntry, res: Response): void {
    entry.lastActivity = Date.now();
    entry.activeStreams++;
    res.once("close", () => {
      entry.activeStreams--;
      entry.lastActivity = Date.now();
    });
  }

  /** Ответ в формате JSON-RPC, совпадающий с ошибками SDK-транспорта. */
  function jsonRpcError(res: Response, status: number, code: number, message: string): void {
    res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
  }

  /**
   * Закрывает сессию: убирает из реестра, пишет итог в лог и закрывает транспорт.
   * Сессия, уже убранная из реестра, повторно не закрывается и не логируется.
   */
  async function closeSession(
    id: string,
    entry: SessionEntry,
    reason: SessionCloseReason,
  ): Promise<void> {
    if (sessions.get(id) !== entry) return;
    sessions.delete(id);
    logSessionClosed(id, entry, reason);
    await entry.transport.close().catch(() => {});
  }

  function logSessionClosed(id: string, entry: SessionEntry, reason: SessionCloseReason): void {
    const seconds = Math.round((Date.now() - entry.createdAt) / 1000);
    logger.info(
      `MCP-сессия закрыта: sid=${shortSessionId(id)} user=${entry.ownerLogin} ` +
        `причина=${reason} длительность=${seconds}с запросов=${entry.requests}`,
    );
  }

  // Интервал проверки TTL: не реже четверти TTL (важно для коротких TTL),
  // но не чаще предела в 60 сек
  const sweepIntervalMs = Math.min(
    SESSION_CLEANUP_INTERVAL_MS,
    Math.max(Math.floor(config.sessionTtlMs / 4), 20),
  );
  const sessionCleanupTimer = setInterval(() => {
    const now = Date.now();
    let cleaned = 0;

    for (const [id, entry] of sessions) {
      if (entry.activeStreams > 0) {
        // Живой SSE-стрим или незавершённый запрос — сессия активна
        entry.lastActivity = now;
        continue;
      }
      if (now - entry.lastActivity > config.sessionTtlMs) {
        void closeSession(id, entry, "ttl");
        cleaned++;
      }
    }

    if (cleaned > 0) {
      logger.debug(`Очищено устаревших сессий: ${cleaned}`);
    }
  }, sweepIntervalMs);

  const app = express();

  // Пути различают регистр: /MCP не совпадает с маршрутом /mcp. Это второй
  // рубеж к проверке токена, которая сама сравнивает путь без учёта регистра.
  // Только до первого app.use/app.get: Express 5 создаёт роутер лениво при
  // первом обращении и берёт настройку из того момента
  app.set("case sensitive routing", true);

  // Версию Express наружу не сообщаем
  app.disable("x-powered-by");
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });

  // За reverse proxy req.ip должен браться из X-Forwarded-For, иначе
  // rate limiting по IP будет видеть только адрес прокси
  if (config.trustProxy !== undefined) {
    app.set("trust proxy", config.trustProxy);
  }

  // Защита от DNS rebinding: браузер жертвы может обратиться к локальному
  // серверу через домен атакующего — тогда Host не совпадёт с белым списком
  if (config.allowedHosts.length > 0) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const rawHost = req.headers.host ?? "";
      let hostname = rawHost;
      try {
        hostname = new URL(`http://${rawHost}`).hostname;
      } catch {
        // некорректный Host не совпадёт ни с одним разрешённым
      }
      if (!config.allowedHosts.includes(hostname)) {
        res.status(403).json({
          error: "forbidden",
          error_description: "Host header is not in the allowed list",
        });
        return;
      }
      next();
    });
  }

  // Request-логирование: успешные запросы на DEBUG, ошибки на WARNING —
  // чтобы инциденты (404 Session not found и т.п.) были видны в логах.
  // finish — обычное завершение ответа, close — обрыв соединения (SSE);
  // на keep-alive сокетах close может прийти с большой задержкой
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    let logged = false;
    const logRequest = () => {
      if (logged) return;
      logged = true;
      const sid = req.headers["mcp-session-id"];
      const line =
        `${req.method} ${sanitizeForLog(req.path)} ${res.statusCode} ${Date.now() - start}ms ` +
        `ip=${req.ip ?? "-"}${sid ? ` session=${shortSessionId(String(sid))}` : ""}` +
        `${req.onecLogin ? ` user=${req.onecLogin}` : ""}`;
      if (res.statusCode >= 400) {
        logger.warning(line);
      } else {
        logger.debug(line);
      }
    };
    res.once("finish", logRequest);
    res.once("close", logRequest);
    next();
  });

  // CORS — корректная обработка credentials + origin
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origins = config.corsOrigins;

    if (origins.includes("*")) {
      res.set("Access-Control-Allow-Origin", "*");
    } else {
      const requestOrigin = req.get("origin");
      if (requestOrigin && origins.includes(requestOrigin)) {
        res.set("Access-Control-Allow-Origin", requestOrigin);
        res.set("Access-Control-Allow-Credentials", "true");
        res.set("Vary", "Origin");
      }
      // Чужой или отсутствующий origin — CORS-заголовки не выставляются
    }

    res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    res.set("Access-Control-Expose-Headers", "Mcp-Session-Id");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  });

  // OAuth2
  let oauth2Store: OAuth2Store | null = null;
  let oauth2Service: OAuth2Service | null = null;
  let authRateLimiter: AuthRateLimiter | null = null;
  if (config.authMode === "oauth2") {
    oauth2Store = new OAuth2Store({
      persistencePath: config.oauth2StorePath,
      graceWindowMs: config.oauth2RefreshGraceMs,
      // В лояльном режиме использованные refresh-токены храним, пока жив
      // выданный при ротации access-токен: опоздавшая параллельная сессия
      // (другое окно Claude Code с тем же файлом креденшилов) идемпотентно
      // догоняется до актуальной пары вместо принудительной реавторизации.
      // В строгом режиме — только grace-окно, дальше reuse = отзыв семьи.
      consumedRetentionMs: config.oauth2RevokeOnReuse
        ? config.oauth2RefreshGraceMs
        : Math.max(config.oauth2RefreshGraceMs, config.oauth2AccessTtl * 1000),
    });

    // Восстанавливаем сохраненные токены до старта приема запросов —
    // иначе первый запрос с валидным Bearer ушел бы в 401, пока snapshot
    // не загружен.
    await oauth2Store.loadSnapshot();

    oauth2Service = new OAuth2Service(
      oauth2Store,
      config.oauth2CodeTtl,
      config.oauth2AccessTtl,
      config.oauth2RefreshTtl,
      { revokeFamilyOnReuse: config.oauth2RevokeOnReuse },
    );
    oauth2Store.startCleanupTask(60_000);
    if (config.oauth2StorePath) {
      oauth2Store.startSnapshotTask(OAUTH2_SNAPSHOT_INTERVAL_MS);
      logger.info(`OAuth2 авторизация включена; снапшот: ${config.oauth2StorePath}`);
      // Проба записи сразу при старте: если каталог снапшота недоступен
      // (типично в Docker — bind-mount каталог, созданный root'ом, при
      // процессе под пользователем node), молчаливый warning раз в 30 сек
      // легко пропустить, а каждый рестарт будет разлогинивать всех клиентов.
      try {
        await oauth2Store.saveSnapshot();
      } catch (e) {
        logger.error(
          `OAuth2-снапшот НЕ записывается (${formatError(e)}). ` +
            `Токены не переживут перезапуск — все клиенты будут вынуждены переавторизоваться. ` +
            `Проверьте права на каталог: в Docker выполните chown -R 1000:1000 на каталог тома ` +
            `(${config.oauth2StorePath}).`,
        );
      }
    } else {
      logger.info("OAuth2 авторизация включена; персистентность отключена (in-memory)");
    }

    // Защита от перебора паролей на /authorize и /token
    if (config.authRateLimitMaxAttempts > 0) {
      authRateLimiter = new AuthRateLimiter({
        maxAttempts: config.authRateLimitMaxAttempts,
        windowMs: config.authRateLimitWindowMs,
        baseBlockMs: config.authRateLimitBlockMs,
      });
      authRateLimiter.startCleanupTask();
      logger.info(
        `Rate limiting авторизации включен: ${config.authRateLimitMaxAttempts} попыток / ${Math.round(config.authRateLimitWindowMs / 1000)}с, блокировка от ${Math.round(config.authRateLimitBlockMs / 1000)}с${config.authRateLimitByIp ? "" : "; учёт по IP отключен"}`,
      );
    } else {
      logger.warning("Rate limiting авторизации ОТКЛЮЧЕН (MCP_AUTH_RATE_LIMIT_MAX_ATTEMPTS=0)");
    }
  }

  // Кэширующий валидатор — используется во всех OAuth-хендлерах
  const validateCreds = createCachedValidator(config);

  // Bearer middleware — до разбора тела: запрос без токена на /mcp получает 401,
  // не заставив сервер разбирать до 50 МБ JSON
  app.use(createBearerMiddleware(config, oauth2Service));

  // Большой лимит тела — только для /mcp (крупные tool calls). Остальным
  // эндпоинтам (OAuth-ручки и пр.) хватает 100kb: иначе неавторизованный
  // клиент мог бы исчерпывать память 50-мегабайтными телами на /token
  app.use("/mcp", express.json({ limit: "50mb" }));
  app.use(express.json({ limit: "100kb" }));
  app.use(express.urlencoded({ extended: true, limit: "100kb" }));

  // Pre-fetch instructions при старте (если есть статические креденшилы).
  // Кеш общий для всех пользователей процесса: это допустимо, только пока
  // instructions от 1С не зависят от пользователя (MCPСервер.ПолучитьТекстИнструкций
  // собирает их из конвенций и глобальных констант). Пользовательские данные в
  // instructions сделали бы этот кеш утечкой между пользователями.
  let cachedInstructions = await prefetchInstructions(config);

  // --- Определяем креды для per-session MCP ---

  function getSessionCredentials(req: Request): {
    username: string;
    password: string;
  } {
    if (config.authMode === "oauth2") {
      return {
        username: req.onecLogin ?? "",
        password: req.onecPassword ?? "",
      };
    }
    return {
      username: config.onecUsername ?? "",
      password: config.onecPassword,
    };
  }

  // --- Владелец MCP-сессии ---

  const ownerKeyOf = createCredentialHasher();

  function requestOwner(req: Request): RequestOwner {
    const creds = getSessionCredentials(req);
    return { key: ownerKeyOf(creds.username, creds.password), login: creds.username };
  }

  function isOwner(entry: SessionEntry, owner: RequestOwner): boolean {
    return entry.ownerKey.length === owner.key.length && timingSafeEqual(entry.ownerKey, owner.key);
  }

  /**
   * Запрос с токеном одной учётки к MCP-сессии, созданной под другой. Так ведёт
   * себя клиент, который делит одну MCP-сессию между пользователями (общий
   * коннектор рабочего пространства); без проверки владельца запрос ушёл бы в 1С
   * под чужой учёткой. Сессия запрос не обслуживает, факт пишется в WARNING.
   */
  function logForeignSession(
    req: Request,
    sessionId: string,
    entry: SessionEntry,
    owner: RequestOwner,
    action: string,
  ): void {
    logger.warning(
      `Запрос к чужой MCP-сессии: ${action}. sid=${shortSessionId(sessionId)} ` +
        `владелец=${entry.ownerLogin} токен=${owner.login} ip=${req.ip ?? "-"} ` +
        `http=${req.method} rpc=${rpcMethodOf(req.body)}`,
    );
  }

  /**
   * Второй рубеж к bearer-middleware: в режиме oauth2 маршрут /mcp не
   * обслуживает запрос, для которого не установлена учётка из токена.
   */
  function requireMcpAuth(req: Request, res: Response, next: NextFunction): void {
    if (config.authMode === "oauth2" && req.onecLogin === undefined) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer error="invalid_token"')
        .json({ error: "invalid_token" });
      return;
    }
    next();
  }

  // =============================================
  // Streamable HTTP транспорт на /mcp
  // =============================================

  app.post("/mcp", requireMcpAuth, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const owner = requestOwner(req);

    // Существующая сессия — только для её владельца. Проверка стоит до
    // trackResponse: чужой запрос не продлевает TTL и не влияет на вытеснение
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing && sessionId) {
      if (isOwner(existing, owner)) {
        existing.requests++;
        trackResponse(existing, res);
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }
      if (!isInitializeRequest(req.body)) {
        // Любое сообщение, включая уведомления и ответы клиента: иначе чужой
        // notifications/cancelled отменил бы запрос владельца, а ответ владельцу
        // по совпавшему JSON-RPC id мог бы уйти в HTTP-ответ чужого запроса
        logForeignSession(req, sessionId, existing, owner, "отклонён, 404");
        jsonRpcError(res, 404, -32001, "Session not found");
        return;
      }
      logForeignSession(req, sessionId, existing, owner, "initialize, создаётся новая сессия");
    }

    // Новая сессия: initialize без session id (спецификация), с устаревшим
    // session id — лояльное восстановление после рестарта сервера или истечения
    // TTL, чтобы клиент не застревал на ошибке, — или с id чужой сессии
    if (isInitializeRequest(req.body)) {
      const creds = getSessionCredentials(req);

      // Health check через кэширующий валидатор (TTL 10 сек): рой
      // переинициализаций после рестарта прокси не превращается в шторм
      // health-check'ов к 1С
      const check = await validateCreds(creds.username, creds.password);
      if (!check.valid) {
        if (check.error === "auth") {
          // Креденшилы перестали приниматься 1С (пароль сменили) —
          // клиент должен пройти авторизацию заново
          logger.warning(
            `Учётка не принята 1С при создании MCP-сессии (пароль сменён или учётка заблокирована): ` +
              `user=${sanitizeForLog(creds.username)} ip=${req.ip ?? "-"}`,
          );
          res
            .status(401)
            .set("WWW-Authenticate", 'Bearer error="invalid_token"')
            .json({ error: "invalid_token" });
          return;
        }
        logger.error(`Не удалось создать MCP-сессию (1С недоступна): ${check.details ?? ""}`);
        res.status(503).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: `1C service unavailable: ${describeFailure(check)}` },
          id: null,
        });
        return;
      }

      let server: McpServer;
      try {
        server = await createMCPProxyServer({
          config,
          username: creds.username,
          password: creds.password,
          instructions: cachedInstructions,
          onInstructionsFetched: (instr) => {
            cachedInstructions = instr;
          },
          skipHealthCheck: true,
          onClientClosing: trackClientClosing,
          // Запись файлов save_file в HTTP-режиме — только в белый каталог
          saveFileAllowedDir: config.saveFileDir ?? join(tmpdir(), "mcp-files"),
        });
      } catch (e) {
        logger.error("Не удалось создать MCP-сессию (1С недоступна)", e);
        res.status(503).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: `1C service unavailable: ${formatOneCError(e)}` },
          id: null,
        });
        return;
      }

      // clientInfo прошёл схему initialize SDK: name и version — строки
      const clientInfo = (
        req.body as { params?: { clientInfo?: { name?: string; version?: string } } }
      ).params?.clientInfo;
      const clientLabel = sanitizeForLog(
        [clientInfo?.name, clientInfo?.version].filter((v) => typeof v === "string").join("/"),
      );

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          // Кап на количество сессий: вытесняем самые старые неактивные,
          // чтобы initialize-шторм не исчерпал память
          while (sessions.size >= config.maxSessions) {
            let oldest: [string, SessionEntry] | undefined;
            for (const candidate of sessions) {
              if (candidate[1].activeStreams > 0) continue;
              if (!oldest || candidate[1].lastActivity < oldest[1].lastActivity) {
                oldest = candidate;
              }
            }
            if (!oldest) break; // все сессии с живыми стримами — не рвём их
            void closeSession(oldest[0], oldest[1], "evicted");
          }
          const now = Date.now();
          sessions.set(id, {
            transport,
            server,
            lastActivity: now,
            activeStreams: 0,
            ownerKey: owner.key,
            ownerLogin: owner.login,
            createdAt: now,
            requests: 1,
          });
          logger.info(
            `MCP-сессия создана: sid=${shortSessionId(id)} user=${owner.login} ` +
              `ip=${req.ip ?? "-"} client=${clientLabel} ua=${sanitizeForLog(req.get("user-agent"))}`,
          );
        },
      });

      transport.onclose = () => {
        const id = transport.sessionId;
        const entry = id ? sessions.get(id) : undefined;
        if (id && entry && entry.transport === transport) {
          sessions.delete(id);
          logSessionClosed(id, entry, "transport");
        }
      };

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally {
        // Транспорт отклонил initialize (например, неверный Accept) или запрос
        // оборвался исключением, и сессия не зарегистрирована: закрываем сервер,
        // иначе его клиент 1С и открытые им сеансы 1С остались бы висеть без владельца
        const registered = transport.sessionId ? sessions.get(transport.sessionId) : undefined;
        if (registered?.transport !== transport) {
          await server.close().catch(() => {});
        }
      }
      return;
    }

    if (sessionId) {
      // Неизвестная/истёкшая сессия: 404 по спецификации MCP — клиент
      // обязан прозрачно начать новую сессию через InitializeRequest
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }

    jsonRpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
  });

  app.get("/mcp", requireMcpAuth, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const entry = sessionId ? sessions.get(sessionId) : undefined;
    if (!sessionId || !entry) {
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }
    const owner = requestOwner(req);
    if (!isOwner(entry, owner)) {
      logForeignSession(req, sessionId, entry, owner, "отклонён, 404");
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }
    entry.requests++;
    trackResponse(entry, res);
    await entry.transport.handleRequest(req, res);
  });

  app.delete("/mcp", requireMcpAuth, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const entry = sessionId ? sessions.get(sessionId) : undefined;
    if (!sessionId || !entry) {
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }
    const owner = requestOwner(req);
    if (!isOwner(entry, owner)) {
      logForeignSession(req, sessionId, entry, owner, "закрытие отклонено, 404");
      jsonRpcError(res, 404, -32001, "Session not found");
      return;
    }
    await closeSession(sessionId, entry, "delete");
    res.status(200).end();
  });

  // =============================================
  // Основные маршруты
  // =============================================

  app.get("/", (_req: Request, res: Response) => {
    const endpoints: Record<string, unknown> = {
      info: "/info",
      health: "/health",
      streamable_http: "/mcp",
    };
    if (config.authMode === "oauth2") {
      endpoints.oauth2 = {
        well_known_prm: "/.well-known/oauth-protected-resource",
        well_known_as: "/.well-known/oauth-authorization-server",
        register: "/register",
        authorize: "/authorize",
        token: "/token",
      };
    }
    res.json({ name: config.serverName, version: config.serverVersion, endpoints });
  });

  app.get("/info", (_req: Request, res: Response) => {
    res.json({
      name: config.serverName,
      version: config.serverVersion,
      description: "MCP-прокси для взаимодействия с 1С",
      endpoints: {
        streamable_http: "/mcp",
        health: "/health",
        info: "/info",
      },
      transports: {
        streamable_http: { endpoint: "/mcp" },
      },
    });
  });

  app.get("/health", async (_req: Request, res: Response) => {
    const result: Record<string, unknown> = {
      name: config.serverName,
      version: config.serverVersion,
      auth: { mode: config.authMode },
      active_sessions: sessions.size,
    };

    if (config.authMode === "none" && config.onecUsername) {
      const credResult = await validateCreds(config.onecUsername, config.onecPassword);
      if (credResult.valid) {
        result.status = "healthy";
        result.onec_connection = "ok";
      } else if (credResult.error === "auth") {
        result.status = "unhealthy";
        result.onec_connection = "auth_failed";
      } else {
        result.status = "unhealthy";
        result.onec_connection = "error";
      }
    } else {
      result.status = "healthy";
      result.onec_connection = "not_checked";
    }

    const statusCode = result.status === "unhealthy" ? 503 : 200;
    res.status(statusCode).json(result);
  });

  // =============================================
  // OAuth2 маршруты
  // =============================================

  if (config.authMode === "oauth2" && oauth2Service) {
    const svc = oauth2Service;
    const limiter = authRateLimiter;

    const redirectPolicy = createRedirectPolicy(config.oauth2AllowedRedirects, config.publicUrl);
    if (redirectPolicy.invalidPatterns.length > 0) {
      logger.warning(
        `MCP_OAUTH2_ALLOWED_REDIRECTS: значения не разбираются как домен и ни с чем не совпадут: ` +
          redirectPolicy.invalidPatterns.map((v) => sanitizeForLog(v, 80)).join(", "),
      );
    }

    /**
     * Ключи rate-limit: по логину 1С и (если не отключено) по IP клиента. Логин
     * без учёта регистра и пробелов по краям: 1С их не различает, и `Bob`/`BOB`
     * иначе давали бы независимые счётчики.
     */
    // Первый ключ — логин: на него ставится резерв попытки (AuthRateLimiter.acquire)
    const rateLimitKeys = (req: Request, username: unknown): string[] => {
      const login = typeof username === "string" ? username.trim().toLowerCase() : "";
      const keys = [`login:${login}`];
      if (config.authRateLimitByIp) {
        keys.push(`ip:${req.ip ?? "unknown"}`);
      }
      return keys;
    };

    /** Кто обращается — для строк журнала безопасности. */
    const clientForLog = (req: Request): string =>
      `ip=${req.ip ?? "-"} ua=${sanitizeForLog(req.get("user-agent"), 120)}`;

    /** Отказ по лимиту попыток — тоже событие: идёт перебор или клиент зациклился. */
    const logRateLimited = (req: Request, username: string, retryAfterMs: number): void => {
      logger.warning(
        `Вход отклонён лимитом попыток: user=${sanitizeForLog(username, 80)} ` +
          `${clientForLog(req)} ручка=${req.path} повтор через ${Math.ceil(retryAfterMs / 1000)}с`,
      );
    };

    const logFailedLogin = (req: Request, username: string): void => {
      logger.warning(
        `Неудачный вход: user=${sanitizeForLog(username, 80)} ${clientForLog(req)} ` +
          `ручка=${req.path}`,
      );
    };

    /**
     * Проверяет redirect_uri по политике. Отказ — страница ошибки и WARNING: так
     * выглядит фишинговая ссылка на страницу входа прокси.
     */
    const rejectRedirect = (req: Request, res: Response, redirectUri: string): boolean => {
      if (redirectPolicy.allows(redirectUri)) return false;
      const host = redirectHostForLog(redirectUri);
      logger.warning(
        `redirect_uri отклонён политикой: ${sanitizeForLog(host, 120)} ${clientForLog(req)} ` +
          `${req.method} ${req.path}`,
      );
      res
        .status(400)
        .send(
          renderErrorPage(
            "Недопустимый адрес возврата",
            `Приложение запросило вход с возвратом на ${host}, а этот адрес не разрешён. ` +
              "Если это ваш MCP-клиент, попросите администратора добавить его домен в MCP_OAUTH2_ALLOWED_REDIRECTS.",
            config,
          ),
        );
      return true;
    };

    // Страница входа и ответы /authorize: не встраиваются во фреймы (clickjacking),
    // не кэшируются и не передают адрес с параметрами OAuth в Referer
    app.use("/authorize", (_req: Request, res: Response, next: NextFunction) => {
      res.set({
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      });
      next();
    });
    // Ответы с токенами не кэшируются (RFC 6749 §5.1)
    app.use("/token", (_req: Request, res: Response, next: NextFunction) => {
      res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
      next();
    });

    const sendPrm = (req: Request, res: Response) => {
      res.json(svc.generatePrmDocument(getPublicUrl(config, req)));
    };
    app.get("/.well-known/oauth-protected-resource", sendPrm);
    // RFC 9728 §3.1: клиенты сначала ищут метаданные по пути ресурса (/mcp)
    app.get("/.well-known/oauth-protected-resource/mcp", sendPrm);

    app.get("/.well-known/oauth-authorization-server", (req: Request, res: Response) => {
      const baseUrl = getPublicUrl(config, req);
      res.json({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        grant_types_supported: ["authorization_code", "refresh_token", "password"],
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp"],
      });
    });

    app.post("/register", (req: Request, res: Response) => {
      const body = req.body ?? {};
      const baseUrl = getPublicUrl(config, req);

      const clientData: Record<string, unknown> = {
        client_id: "mcp-public-client",
        client_secret: "",
        client_id_issued_at: Math.floor(Date.now() / 1000),
        grant_types: ["authorization_code", "refresh_token", "password"],
        response_types: ["code"],
        redirect_uris: [
          `${baseUrl}/callback`,
          "http://localhost/callback",
          "http://127.0.0.1/callback",
        ],
        token_endpoint_auth_method: "none",
        application_type: "web",
      };

      if (Array.isArray(body.redirect_uris)) {
        const uris = clientData.redirect_uris as string[];
        for (const uri of body.redirect_uris) {
          if (!uris.includes(uri)) uris.push(uri);
        }
      }

      const clientName = sanitizeForLog(
        typeof body.client_name === "string" ? body.client_name : undefined,
        80,
      );
      const requested: unknown[] = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      const outside = requested.filter(
        (uri) => typeof uri !== "string" || !redirectPolicy.allows(uri),
      );
      if (outside.length > 0) {
        // Регистрация сама по себе ничего не открывает, но такой клиент получит
        // отказ на /authorize — а если это фишинг, след останется здесь
        logger.warning(
          `Регистрация клиента с redirect_uri вне политики: ` +
            `${outside
              .slice(0, 5)
              .map((u) => sanitizeForLog(redirectHostForLog(String(u)), 120))
              .join(", ")}` +
            `${outside.length > 5 ? ` и ещё ${outside.length - 5}` : ""} ` +
            `client=${clientName} ${clientForLog(req)}`,
        );
      }
      logger.info(
        `Client registration: вернули фиксированный client_id='mcp-public-client' ` +
          `client=${clientName} ${clientForLog(req)}`,
      );
      res.json(clientData);
    });

    app.get("/authorize", (req: Request, res: Response) => {
      const {
        response_type,
        client_id,
        redirect_uri,
        state,
        code_challenge,
        code_challenge_method,
      } = req.query as Record<string, string>;

      if (
        !response_type ||
        !client_id ||
        !redirect_uri ||
        !code_challenge ||
        !code_challenge_method
      ) {
        res
          .status(400)
          .send(renderErrorPage("Ошибка", "Отсутствуют обязательные параметры OAuth2", config));
        return;
      }
      if (response_type !== "code") {
        res
          .status(400)
          .send(renderErrorPage("Ошибка", "Поддерживается только response_type=code", config));
        return;
      }
      if (code_challenge_method !== "S256") {
        res
          .status(400)
          .send(
            renderErrorPage("Ошибка", "Поддерживается только code_challenge_method=S256", config),
          );
        return;
      }

      if (rejectRedirect(req, res, redirect_uri)) return;

      const qs = new URLSearchParams({
        redirect_uri,
        state: state ?? "",
        code_challenge,
      }).toString();

      res.type("html").send(renderLoginPage(qs, config, redirectHostForLog(redirect_uri)));
    });

    app.post("/authorize", async (req: Request, res: Response) => {
      // Без тела формы (не тот Content-Type) body-parser оставляет undefined
      const { username, password } = (req.body ?? {}) as Record<string, unknown>;
      const { redirect_uri, state, code_challenge } = req.query as Record<string, string>;

      if (
        !redirect_uri ||
        !code_challenge ||
        typeof username !== "string" ||
        !username ||
        (password !== undefined && typeof password !== "string")
      ) {
        res
          .status(400)
          .send(renderErrorPage("Ошибка", "Отсутствуют обязательные параметры", config));
        return;
      }
      if (rejectRedirect(req, res, redirect_uri)) return;

      const rlKeys = rateLimitKeys(req, username);
      const rl = limiter?.acquire(rlKeys, rlKeys.slice(0, 1));
      if (rl && !rl.allowed) {
        logRateLimited(req, username, rl.retryAfterMs);
        const retryAfterSec = Math.ceil(rl.retryAfterMs / 1000);
        res
          .status(429)
          .set("Retry-After", String(retryAfterSec))
          .send(
            renderErrorPage(
              "Слишком много попыток",
              `Превышен лимит неудачных попыток входа. Повторите через ${retryAfterSec} сек.`,
              config,
            ),
          );
        return;
      }

      let result: CredentialValidationResult;
      try {
        result = await validateCreds(username, password ?? "");
        if (!result.valid && result.error === "auth") {
          limiter?.recordFailure(rlKeys);
        } else if (result.valid) {
          limiter?.recordSuccess(rlKeys);
        }
      } finally {
        if (rl?.allowed) rl.release();
      }
      if (!result.valid) {
        if (result.error === "auth") {
          logFailedLogin(req, username);
        }
        if (result.error === "connection") {
          res
            .status(503)
            .send(
              renderErrorPage(
                "Ошибка подключения к 1С",
                result.hint
                  ? `Не удалось подключиться к серверу 1С. ${result.hint}`
                  : "Не удалось подключиться к серверу 1С",
                config,
                result.details ?? undefined,
              ),
            );
        } else {
          res
            .status(401)
            .send(renderErrorPage("Ошибка авторизации", "Неверный логин или пароль 1С", config));
        }
        return;
      }

      const code = svc.generateAuthorizationCode(
        username,
        password ?? "",
        redirect_uri,
        code_challenge,
      );

      const redirectUrl = buildRedirectUrl(redirect_uri, state ? { code, state } : { code });
      logger.info(
        `Authorization code выдан: user=${sanitizeForLog(username, 80)} ` +
          `redirect=${sanitizeForLog(redirectHostForLog(redirect_uri), 120)} ${clientForLog(req)}`,
      );
      res.redirect(302, redirectUrl);
    });

    app.post("/token", async (req: Request, res: Response) => {
      // Без тела (не тот Content-Type) body-parser оставляет undefined; поля — только строки
      const body = (req.body ?? {}) as Record<string, unknown>;
      const field = (name: string): string | undefined => {
        const value = body[name];
        return typeof value === "string" ? value : undefined;
      };
      const grant_type = field("grant_type");
      const code = field("code");
      const redirect_uri = field("redirect_uri");
      const code_verifier = field("code_verifier");
      const refresh_token = field("refresh_token");
      const username = field("username");
      const password = field("password");

      // Password Grant
      if (grant_type === "password") {
        if (!username) {
          res.status(400).json({
            error: "invalid_request",
            error_description: "Missing username",
          });
          return;
        }

        const rlKeys = rateLimitKeys(req, username);
        const rl = limiter?.acquire(rlKeys, rlKeys.slice(0, 1));
        if (rl && !rl.allowed) {
          logRateLimited(req, username, rl.retryAfterMs);
          const retryAfterSec = Math.ceil(rl.retryAfterMs / 1000);
          res
            .status(429)
            .set("Retry-After", String(retryAfterSec))
            .json({
              error: "rate_limited",
              error_description: `Too many failed login attempts, retry after ${retryAfterSec}s`,
            });
          return;
        }

        let credResult: CredentialValidationResult;
        try {
          credResult = await validateCreds(username, password ?? "");
          if (!credResult.valid && credResult.error === "auth") {
            limiter?.recordFailure(rlKeys);
          } else if (credResult.valid) {
            limiter?.recordSuccess(rlKeys);
          }
        } finally {
          if (rl?.allowed) rl.release();
        }
        if (!credResult.valid) {
          if (credResult.error === "connection") {
            res.status(503).json({
              error: "server_error",
              error_description: `Unable to connect to 1C: ${describeFailure(credResult) || "unknown error"}`,
            });
          } else {
            logFailedLogin(req, username);
            res.status(400).json({
              error: "invalid_grant",
              error_description: "Invalid username or password",
            });
          }
          return;
        }

        const result = svc.generateTokensFromCredentials(username, password ?? "");

        logger.info(
          `Password grant выдан: user=${sanitizeForLog(username, 80)} ${clientForLog(req)}`,
        );
        res.json({
          access_token: result.accessToken,
          token_type: result.tokenType,
          expires_in: result.expiresIn,
          refresh_token: result.refreshToken,
          scope: "mcp",
        });
        return;
      }

      // Authorization Code Grant
      if (grant_type === "authorization_code") {
        if (!code || !redirect_uri || !code_verifier) {
          res.status(400).json({
            error: "invalid_request",
            error_description: "Missing required parameters",
          });
          return;
        }

        const result = svc.exchangeCodeForTokens(code, redirect_uri, code_verifier);
        if (!result) {
          // Повтор кода, чужой redirect_uri или неверный PKCE verifier: так выглядит
          // попытка воспользоваться перехваченным кодом
          logger.warning(
            `Обмен authorization code отклонён: ` +
              `redirect=${sanitizeForLog(redirectHostForLog(redirect_uri), 120)} ${clientForLog(req)}`,
          );
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Invalid or expired authorization code",
          });
          return;
        }

        res.json({
          access_token: result.accessToken,
          token_type: result.tokenType,
          expires_in: result.expiresIn,
          refresh_token: result.refreshToken,
          scope: "mcp",
        });
        return;
      }

      // Refresh Token
      if (grant_type === "refresh_token") {
        if (!refresh_token) {
          res.status(400).json({
            error: "invalid_request",
            error_description: "Missing refresh_token",
          });
          return;
        }

        const result = svc.refreshTokens(refresh_token, clientForLog(req));
        if (result.kind !== "ok") {
          // replay (использование после grace-окна) и invalid (нет токена /
          // истек) одинаково возвращают invalid_grant — клиент в обоих
          // случаях должен заново пройти авторизацию. Отличие только в
          // логе и том, что для replay вся семья токенов уже отозвана
          // в OAuth2Service.refreshTokens.
          res.status(400).json({
            error: "invalid_grant",
            error_description:
              result.kind === "replay"
                ? "Refresh token reuse detected; token family revoked"
                : "Invalid or expired refresh token",
          });
          return;
        }

        res.json({
          access_token: result.tokens.accessToken,
          token_type: result.tokens.tokenType,
          expires_in: result.tokens.expiresIn,
          refresh_token: result.tokens.refreshToken,
          scope: "mcp",
        });
        return;
      }

      res.status(400).json({
        error: grant_type ? "unsupported_grant_type" : "invalid_request",
        error_description: grant_type
          ? `Grant type '${sanitizeForLog(grant_type, 40)}' not supported`
          : "Missing grant_type",
      });
    });
  }

  // --- 404 и error handler в формате OAuth2 ---
  // MCP SDK 1.29 при discovery строго валидирует тела ошибок по OAuth-схеме
  // ({error, error_description}). Любой 404 без этих полей ломает клиента.

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: "not_found",
      error_description: `Endpoint ${req.method} ${req.path} not found`,
    });
  });

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    // body-parser и прочие middleware выставляют статус ошибки
    // (например, 413 Payload Too Large) — не подменяем его на 500
    const status = (err as { status?: number }).status ?? 500;
    const where = `${req.method} ${sanitizeForLog(req.path)} ip=${req.ip ?? "-"}`;
    if (status >= 500) {
      logger.error(`Unhandled error (${where})`, err);
    } else {
      // Ошибки клиента (битый JSON, слишком большое тело): без стека — сообщение
      // body-parser может содержать фрагмент тела, в том числе пароль
      logger.warning(`Отклонён некорректный запрос (${where}): ${status} ${err.name}`);
    }
    if (res.headersSent) return;
    const expose = (err as { expose?: boolean }).expose === true;
    res.status(status).json({
      error:
        status === 413 ? "payload_too_large" : status >= 500 ? "server_error" : "invalid_request",
      // Текст внутренней ошибки (TypeError и пр.) наружу не отдаём
      error_description:
        status >= 500 ? "Internal server error" : expose ? err.message : "Bad request",
    });
  });

  // --- Освобождение ресурсов (graceful shutdown / тесты) ---

  const dispose = async (): Promise<void> => {
    clearInterval(sessionCleanupTimer);
    authRateLimiter?.stopCleanupTask();
    if (oauth2Store) {
      oauth2Store.stopCleanupTask();
      oauth2Store.stopSnapshotTask();
      // Финальный снапшот, чтобы перезапуск не сбросил клиентов на /authorize
      try {
        await oauth2Store.saveSnapshot();
      } catch (e) {
        logger.warning(`Не удалось сохранить финальный OAuth2-снапшот: ${formatError(e)}`);
      }
    }

    // Закрываем все транспорты сессий параллельно
    await Promise.allSettled(
      Array.from(sessions.entries()).map(([id, entry]) => closeSession(id, entry, "shutdown")),
    );
    sessions.clear();
    // Транспорты закрыты, их клиенты 1С завершают сеансы — дожидаемся, но не дольше
    // CLIENT_CLOSE_WAIT_MS: долгий вызов в полёте не должен держать остановку
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...clientClosings]),
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, CLIENT_CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(waitTimer);
  };

  return { app, dispose };
}

export async function runHttpServer(config: Config): Promise<void> {
  const { app, dispose } = await createHttpApp(config);

  const httpServer = createServer(app);
  httpServer.listen(config.port, config.host, () => {
    logger.info(`HTTP-сервер запущен на ${config.host}:${config.port}`);
  });

  // Graceful shutdown — ожидаем завершения активных сессий
  const shutdown = async () => {
    logger.info("Остановка HTTP-сервера...");
    // Сначала перестаём принимать соединения: пока dispose ждёт закрытия
    // сессий, новые initialize создавали бы сессии, которые никто не закроет
    httpServer.close();
    await dispose();
    // Рвём keep-alive и SSE-соединения: иначе close() будет ждать их
    // закрытия бесконечно и процесс зависнет до kill-таймаута
    httpServer.closeAllConnections();
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  // Ждем завершения
  await new Promise<void>((resolve) => {
    httpServer.on("close", resolve);
  });
}
