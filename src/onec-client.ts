/**
 * Клиент для взаимодействия с HTTP-сервисом 1С.
 */

import { createHash } from "node:crypto";
import { Agent, type Dispatcher } from "undici";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createLogger, sanitizeForLog } from "./logger.js";

const logger = createLogger("onec-client");

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface Tool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown; // прозрачное проксирование (annotations и др.)
}

interface Resource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}

interface Prompt {
  name: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
  [key: string]: unknown;
}

interface ContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface ResourceContent {
  uri?: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

interface PromptMessage {
  role: string;
  content: { type: string; text: string };
}

/** Сколько байт тела ошибочного ответа читаем (страница IIS — около 7 КБ). */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Длина текста ошибки в message: он уходит клиенту и на страницу входа. */
const MAX_SUMMARY_LENGTH = 300;
/** Длина полных подробностей для лога. */
const MAX_DETAIL_LENGTH = 2000;

/**
 * Сбой обращения к 1С.
 *
 * message — короткая сводка без внутренних адресов и путей, её безопасно
 * показывать пользователю. hint — вероятная причина и что проверить.
 * detail — полные подробности только для лога.
 */
export class OneCRequestError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "OneCRequestError";
  }
}

/** Ответ 1С (или веб-сервера перед ней) с кодом, отличным от 2xx. */
export class OneCHttpError extends OneCRequestError {
  constructor(
    readonly statusCode: number,
    message: string,
    hint?: string,
    detail?: string,
  ) {
    super(message, hint, detail);
    this.name = "OneCHttpError";
  }
}

/** Не удалось дозвониться до 1С: отказ в соединении, DNS, таймаут. */
export class OneCConnectionError extends OneCRequestError {
  constructor(
    readonly code: string,
    message: string,
    hint?: string,
    detail?: string,
  ) {
    super(message, hint, detail);
    this.name = "OneCConnectionError";
  }
}

/**
 * Текст ошибки для пользователя: сводка и подсказка. Для чужих ошибок — только
 * сообщение: стек с путями сборки уходит в лог, а не MCP-клиенту.
 */
export function formatOneCError(err: unknown): string {
  if (err instanceof OneCRequestError) {
    return err.hint ? `${err.message}. ${err.hint}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function hintForHttpStatus(status: number, iisModule: string | undefined): string | undefined {
  if (status >= 500 && iisModule === "IsapiModule") {
    return (
      "Вероятно, информационную базу 1С необходимо опубликовать на веб-сервере " +
      "(или переопубликовать, если публикация повреждена). Проверьте также, что сервер 1С " +
      "запущен, а версия wsisapi.dll соответствует платформе."
    );
  }
  if (status === 404) {
    return (
      "HTTP-сервис не найден. Проверьте MCP_ONEC_URL (имя публикации базы), " +
      "MCP_ONEC_SERVICE_ROOT и что в конфигурации опубликован HTTP-сервис MCP."
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    return (
      "Веб-сервер или прокси перед 1С не получил ответ. Проверьте, что веб-сервер " +
      "и сервер 1С запущены."
    );
  }
  if (status >= 500) {
    return "1С вернула внутреннюю ошибку. Подробности — в журнале регистрации 1С и в логе прокси.";
  }
  return undefined;
}

function hintForConnectionCode(code: string): string {
  switch (code) {
    case "ECONNREFUSED":
      return (
        "Соединение отклонено. Проверьте MCP_ONEC_URL и что веб-сервер 1С запущен и " +
        "слушает указанный порт."
      );
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return (
        "Имя сервера не найдено. Проверьте адрес в MCP_ONEC_URL (из Docker-контейнера " +
        "localhost указывает на сам контейнер, а не на хост)."
      );
    default:
      if (/TIMEOUT|TIMEDOUT|UNREACH/.test(code)) {
        return (
          "Сервер 1С не отвечает. Проверьте сетевой доступ, брандмауэр и значение " +
          "MCP_ONEC_URL."
        );
      }
      return "Соединение с 1С не удалось. Проверьте MCP_ONEC_URL и сетевой доступ к серверу 1С.";
  }
}

/** Код сетевой ошибки undici/Node (ECONNREFUSED, UND_ERR_*), если это она. */
function networkErrorCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const code =
    (err as { code?: unknown }).code ?? (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(code) ? code : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function htmlToText(html: string): string {
  return collapseWhitespace(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      // IIS в первой ячейке таблицы теряет амперсанд («nbsp;»), поэтому & необязателен
      .replace(/&?nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&amp;/gi, "&"),
  );
}

// Блок «Подробные сведения об ошибке» страницы IIS (русская и английская локали)
const IIS_ERROR_RE =
  /(?:Модуль|Module)\s+(\S+)\s+(?:Уведомление|Notification)\s+\S+\s+(?:Обработчик|Handler)\s+(.+?)\s+(?:Код ошибки|Error Code)\s+(\S+)/;
const IIS_URL_RE = /(?:Запрошенный URL-адрес|Requested URL)\s+(\S+)/;
const IIS_PATH_RE =
  /(?:Физический путь|Physical Path)\s+(.+?)(?=\s+(?:Метод входа|Logon Method)|$)/;

/** BOM в начале тела: веб-расширение 1С отдаёт с ним XML и JSON исключений. */
const LEADING_BOM = new RegExp(`^${String.fromCharCode(0xfeff)}`);

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Тексты descr из исключения веб-расширения 1С (XML или JSON с BOM):
 * сначала вложенное исключение — оно точнее, — затем внешнее.
 */
function vrsDescriptions(rawBody: string): string[] {
  const body = rawBody.replace(LEADING_BOM, "").trim();
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as {
        exception?: { descr?: unknown; inner?: { descr?: unknown } };
      };
      return [parsed.exception?.inner?.descr, parsed.exception?.descr].filter(
        (d): d is string => typeof d === "string",
      );
    } catch {
      return [];
    }
  }
  return Array.from(body.matchAll(/<descr[^>]*>([\s\S]*?)<\/descr>/g), (m) =>
    unescapeXml(m[1] ?? ""),
  );
}

/**
 * Разбирает тело ошибочного ответа в короткую сводку (для message) и
 * полные подробности (для лога). Тело может быть страницей IIS, исключением
 * веб-расширения 1С (XML/JSON), JSON или простым текстом.
 */
function describeErrorBody(
  contentType: string,
  rawBody: string,
): { summary: string; detail: string; iisModule?: string } {
  const body = rawBody.replace(LEADING_BOM, "").trim();
  if (!body) return { summary: "", detail: "" };

  if (body.includes(VRS_NAMESPACE)) {
    const descriptions = vrsDescriptions(body);
    if (descriptions.length > 0) {
      // Первая строка каждого descr: дальше идут ID и пути исходников платформы
      const summary = descriptions
        .map((d) => collapseWhitespace(d.split("\n")[0] ?? ""))
        .join(" / ");
      return {
        summary: truncate(summary, MAX_SUMMARY_LENGTH),
        detail: truncate(collapseWhitespace(descriptions.join(" / ")), MAX_DETAIL_LENGTH),
      };
    }
  }

  if (/json/i.test(contentType) || body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
      const nested = (parsed.error as { message?: unknown } | undefined)?.message;
      const text = [nested, parsed.error, parsed.message].find((v) => typeof v === "string");
      if (typeof text === "string" && text.trim()) {
        return { summary: truncate(collapseWhitespace(text), MAX_SUMMARY_LENGTH), detail: body };
      }
    } catch {
      // не JSON — разбираем как текст ниже
    }
  }

  if (/html/i.test(contentType) || /^<(!doctype|html)/i.test(body)) {
    const text = htmlToText(body);
    const iis = IIS_ERROR_RE.exec(text);
    if (iis) {
      const summary = `${iis[1]} / ${iis[2]} / ${iis[3]}`;
      const url = IIS_URL_RE.exec(text)?.[1];
      const path = IIS_PATH_RE.exec(text)?.[1];
      const extra = [url && `URL: ${url}`, path && `путь: ${path}`].filter(Boolean);
      return { summary, detail: [summary, ...extra].join("; "), iisModule: iis[1] };
    }
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
    const summary = collapseWhitespace(title ? htmlToText(title) : text);
    return {
      summary: truncate(summary, MAX_SUMMARY_LENGTH),
      detail: truncate(text, MAX_DETAIL_LENGTH),
    };
  }

  const text = collapseWhitespace(body);
  return {
    summary: truncate(text, MAX_SUMMARY_LENGTH),
    detail: truncate(text, MAX_DETAIL_LENGTH),
  };
}

async function readBodyCapped(body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Выход из for await закрывает поток, остаток тела не скачивается
  for await (const chunk of body) {
    chunks.push(Buffer.from(chunk));
    size += chunk.length;
    if (size >= maxBytes) break;
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8");
}

/** Управление сеансами 1С: auto — заголовком IBSession, если публикация их выдаёт; off — никогда. */
export type OneCSessionManagement = "auto" | "off";

export interface OneCSessionOptions {
  /** По умолчанию auto. */
  management?: OneCSessionManagement;
  /** Максимум одновременных сеансов 1С клиента (по умолчанию 4). */
  poolSize?: number;
  /** Максимальный возраст сеанса 1С, мс (по умолчанию 15 мин). */
  maxAgeMs?: number;
}

const DEFAULT_SESSION_POOL_SIZE = 4;
const DEFAULT_SESSION_MAX_AGE_MS = 15 * 60_000;
/** Таймаут запроса IBSession: finish — закрытие не должно держать завершение процесса. */
const SESSION_FINISH_TIMEOUT_MS = 5_000;

/**
 * Сеанс 1С, открытый заголовком `IBSession: start`.
 *
 * Значение cookie — самостоятельные учётные данные: 1С исполняет запрос с живым
 * cookie под владельцем сеанса, не сверяя Authorization. Поэтому cookie живёт
 * только в пуле одного клиента (одной учётки), не логируется и не сохраняется.
 */
interface OneCSession {
  cookie: string;
  createdAt: number;
  /** Когда сеанс последний раз вернулся в пул: простой дольше потерянного — тоже под подозрением. */
  lastUsedAt: number;
  busy: boolean;
  /** Короткий хеш cookie — для корреляции в логах вместо самого значения. */
  tag: string;
}

/** Чем запрос пользуется: сеансом из пула, открытием нового сеанса или ничем. */
type SessionSlot = { kind: "session"; session: OneCSession } | { kind: "start" } | { kind: "none" };

/**
 * Режим публикации, как его увидел клиент: unknown — ещё не ясно; managed — 1С
 * выдаёт cookie на `IBSession: start` (reuseSessions=use); unmanaged — не выдаёт
 * (AutoUse/DontUse), запросы идут как раньше, только с Authorization.
 */
type SessionMode = "unknown" | "managed" | "unmanaged";

/**
 * Ответ веб-расширения 1С «сеанса нет». Возникает до вызова обработчика
 * HTTP-сервиса, поэтому повтор запроса не исполнит его дважды.
 *   - header-required: 400, нет заголовка управления сеансами и cookie, либо
 *     cookie неизвестного сеанса;
 *   - gone: исключение с вложенным SeanceContextException «Сеанс отсутствует
 *     или удален» — сеанс завершён или истёк (GET получает 404, POST — 500).
 *     Без сеанса обработчик не запускается. Остаточный риск — сеанс, удалённый
 *     администратором во время выполнения запроса: такой ответ неотличим.
 */
type NoSessionKind = "header-required" | "gone";

const VRS_NAMESPACE = "http://v8.1c.ru/8.2/virtual-resource-system";

function detectNoSession(status: number, body: string): NoSessionKind | undefined {
  // Код зависит от метода: GET — 404, POST — 500 («Ошибка работы сеанса»,
  // reason -3); признак один — вложенный SeanceContextException
  if (body.includes(VRS_NAMESPACE) && body.includes("SeanceContextException")) return "gone";
  if (status === 400 && body.includes(VRS_NAMESPACE)) {
    const descr = vrsDescriptions(body).join(" ");
    if (/управления сеансами|session/i.test(descr)) return "header-required";
  }
  return undefined;
}

/** Значение cookie ibsession из Set-Cookie (строка или массив, имя без учёта регистра). */
function sessionCookieFrom(headers: Dispatcher.ResponseData["headers"]): string | undefined {
  const raw = headers["set-cookie"];
  const lines = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const line of lines) {
    const m = /^\s*(ibsession)=([^;\s]+)/i.exec(line);
    if (m) return `${m[1]}=${m[2]}`;
  }
  return undefined;
}

function cookieTag(cookie: string): string {
  return createHash("sha256").update(cookie).digest("hex").slice(0, 8);
}

function hintForNoSession(kind: NoSessionKind, management: OneCSessionManagement): string {
  if (management === "off") {
    return (
      "HTTP-сервис 1С работает с повторным использованием сеансов (reuseSessions=use) и " +
      "требует заголовок IBSession. Включите MCP_ONEC_SESSION_MANAGEMENT=auto или переведите " +
      "сервис в режим AutoUse."
    );
  }
  return kind === "gone"
    ? "Сеанс 1С завершён (истёк или закрыт администратором) во время запроса. Повторите запрос."
    : "1С не приняла сеанс прокси и не открыла новый. Проверьте настройки повторного использования сеансов публикации (reuseSessions).";
}

export class OneCClient {
  private readonly serviceBaseUrl: string;
  private readonly authHeader: string;
  private readonly login: string;
  private readonly agent: Agent;
  private readonly originUrl: string;
  private readonly rpcPath: string;
  private readonly healthPath: string;
  private readonly timeout: number;
  private rpcIdCounter = 0;

  // --- Сеансы 1С ---
  private readonly management: OneCSessionManagement;
  private readonly poolSize: number;
  private readonly maxAgeMs: number;
  private mode: SessionMode = "unknown";
  private readonly sessions: OneCSession[] = [];
  /** Запросы с `IBSession: start` в полёте — занимают места пула. */
  private opening = 0;
  private readonly slotWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  private readonly pendingFinishes = new Set<Promise<void>>();

  // --- Жизненный цикл ---
  private inFlight = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    baseUrl: string,
    username: string,
    password: string,
    serviceRoot: string = "mcp",
    timeout: number = 120_000,
    sessionOptions: OneCSessionOptions = {},
  ) {
    this.serviceBaseUrl = OneCClient.buildServiceUrl(baseUrl, serviceRoot);
    this.authHeader = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
    this.login = username || "-";
    this.timeout = timeout;
    this.management = sessionOptions.management ?? "auto";
    this.poolSize = Math.max(1, sessionOptions.poolSize ?? DEFAULT_SESSION_POOL_SIZE);
    this.maxAgeMs = Math.max(1, sessionOptions.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS);
    if (this.management === "off") this.mode = "unmanaged";

    // Кешируем разобранные URL для повторного использования
    const rpcParsed = new URL(`${this.serviceBaseUrl}/rpc`);
    const healthParsed = new URL(`${this.serviceBaseUrl}/health`);
    this.originUrl = rpcParsed.origin;
    this.rpcPath = rpcParsed.pathname + rpcParsed.search;
    this.healthPath = healthParsed.pathname + healthParsed.search;

    // Connection pool
    this.agent = new Agent({
      connections: 20,
      pipelining: 1,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
    });

    logger.debug(`Базовый URL HTTP-сервиса: ${this.serviceBaseUrl}`);
  }

  static buildServiceUrl(baseUrl: string, serviceRoot: string): string {
    return `${baseUrl.replace(/\/+$/, "")}/hs/${serviceRoot.replace(/^\/+|\/+$/g, "")}`;
  }

  private ensureOpen(): void {
    if (this.closing) {
      throw new Error("OneCClient уже закрыт");
    }
  }

  // --- Пул сеансов 1С ---

  /**
   * Место для запроса: свободный сеанс пула; при его отсутствии и свободном
   * месте — открытие нового (`IBSession: start` в самом запросе); иначе ожидание.
   * 1С выполняет запросы одного сеанса последовательно, поэтому параллельным
   * вызовам нужны разные сеансы — иначе ожидание в очереди 1С съедает таймаут.
   *
   * `forceStart` — повтор после потери сеанса: сеансы пула не берутся (после
   * долгого простоя они, скорее всего, мертвы так же), открывается новый; если
   * пул полон, ради него закрывается свободный сеанс.
   */
  private async acquireSlot(forceStart = false): Promise<SessionSlot> {
    for (;;) {
      this.ensureOpen();
      if (this.mode === "unmanaged") return { kind: "none" };

      this.retireExpiredFree();
      const free = this.sessions.find((s) => !s.busy);
      if (free && !forceStart) {
        free.busy = true;
        return { kind: "session", session: free };
      }
      if (this.sessions.length + this.opening < this.poolSize) {
        this.opening++;
        return { kind: "start" };
      }
      if (free) {
        this.retire(free, "место для нового сеанса");
        continue;
      }
      await new Promise<void>((resolve, reject) => this.slotWaiters.push({ resolve, reject }));
    }
  }

  /**
   * Возврат места. `cookie` — значение из Set-Cookie ответа, `dead` — 1С ответила,
   * что сеанса нет, `ok` — запрос успешен (2xx), `broken` — ответа нет (таймаут,
   * обрыв): 1С, возможно, ещё исполняет запрос в этом сеансе.
   */
  private releaseSlot(
    slot: SessionSlot,
    outcome: { cookie?: string; dead?: boolean; ok?: boolean; broken?: string },
  ): void {
    if (slot.kind === "start") {
      this.opening--;
      if (outcome.cookie && !outcome.dead) {
        const session: OneCSession = {
          cookie: outcome.cookie,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          busy: false,
          tag: cookieTag(outcome.cookie),
        };
        this.sessions.push(session);
        this.mode = "managed";
        logger.info(
          `Сеанс 1С открыт: user=${this.login} сеанс=${session.tag} ` +
            `в пуле ${this.sessions.length}/${this.poolSize}`,
        );
      } else if (outcome.ok && !outcome.cookie) {
        // Успешный ответ на start без cookie: публикация не управляет сеансами
        // по заголовку (AutoUse/DontUse) — дальше запросы как раньше
        this.switchToUnmanaged();
      }
    } else if (slot.kind === "session") {
      const session = slot.session;
      session.busy = false;
      if (outcome.broken) {
        // 1С исполняет запросы сеанса последовательно: следующий вызов в этом
        // сеансе встал бы в очередь за зависшим и тоже упал по таймауту
        logger.warning(
          `Сеанс 1С выведен из пула после сбоя запроса (${outcome.broken}): ` +
            `user=${this.login} сеанс=${session.tag}`,
        );
        this.retire(session, "сбой запроса");
      } else if (outcome.dead) {
        this.removeSession(session);
        // Свободные сеансы, простаивающие не меньше потерянного, скорее всего
        // истекли вместе с ним: закрываем их, а не раздаём следующим запросам
        for (const other of [...this.sessions]) {
          if (!other.busy && other.lastUsedAt <= session.lastUsedAt) {
            this.retire(other, "простой не меньше потерянного сеанса");
          }
        }
      } else {
        session.lastUsedAt = Date.now();
        if (outcome.cookie && outcome.cookie !== session.cookie) {
          session.cookie = outcome.cookie;
          session.tag = cookieTag(outcome.cookie);
        }
        if (Date.now() - session.createdAt > this.maxAgeMs) {
          this.retire(session, "срок сеанса");
        }
      }
    }
    this.wakeWaiters(this.mode === "unmanaged" ? Infinity : 1);
  }

  private switchToUnmanaged(): void {
    if (this.mode === "unmanaged") return;
    const wasManaged = this.mode === "managed";
    this.mode = "unmanaged";
    // Первое определение режима — норма для AutoUse; уход из managed значит, что
    // публикацию перевели из reuseSessions=use на лету — это стоит видеть в логе
    const message = `1С не выдала сеанс на IBSession: start — работа без управления сеансами: user=${this.login}`;
    if (wasManaged) {
      logger.info(`${message} (публикация перестала выдавать сеансы)`);
    } else {
      logger.debug(message);
    }
    for (const session of [...this.sessions]) {
      if (!session.busy) this.retire(session, "публикация без управления сеансами");
    }
  }

  private wakeWaiters(count: number): void {
    for (let i = 0; i < count && this.slotWaiters.length > 0; i++) {
      this.slotWaiters.shift()?.resolve();
    }
  }

  private removeSession(session: OneCSession): void {
    const i = this.sessions.indexOf(session);
    if (i >= 0) this.sessions.splice(i, 1);
  }

  private retireExpiredFree(): void {
    const now = Date.now();
    for (const session of [...this.sessions]) {
      if (!session.busy && now - session.createdAt > this.maxAgeMs) {
        this.retire(session, "срок сеанса");
      }
    }
  }

  /** Убирает сеанс из пула и завершает его в 1С в фоне (close() дождётся). */
  private retire(session: OneCSession, reason: string): void {
    this.removeSession(session);
    const p = this.finishSession(session, reason).finally(() => this.pendingFinishes.delete(p));
    this.pendingFinishes.add(p);
  }

  private async finishSession(session: OneCSession, reason: string): Promise<void> {
    try {
      const response = await this.agent.request({
        origin: this.originUrl,
        path: this.healthPath,
        method: "GET",
        headers: { authorization: this.authHeader, cookie: session.cookie, IBSession: "finish" },
        headersTimeout: SESSION_FINISH_TIMEOUT_MS,
        bodyTimeout: SESSION_FINISH_TIMEOUT_MS,
      });
      await response.body.dump();
      logger.info(
        `Сеанс 1С закрыт: user=${this.login} сеанс=${session.tag} причина=${reason} ` +
          `HTTP ${response.statusCode}`,
      );
    } catch (e) {
      logger.debug(
        `Не удалось завершить сеанс 1С ${session.tag}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // --- Запросы ---

  /**
   * Запрос к 1С с учётом сеансов. `consume` читает успешный ответ целиком: место
   * в пуле освобождается после него. Ответ «сеанса нет» повторяется один раз с
   * новым сеансом; таймауты, сетевые ошибки и прочие ответы не повторяются.
   */
  private async execute<T>(
    path: string,
    options: { method?: string; body?: string; json?: boolean },
    consume: (response: Dispatcher.ResponseData) => Promise<T>,
  ): Promise<T> {
    this.ensureOpen();
    this.inFlight++;
    try {
      return await this.executeAttempt(path, options, consume, true);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) {
        for (const resolve of this.idleWaiters.splice(0)) resolve();
      }
    }
  }

  private async executeAttempt<T>(
    path: string,
    options: { method?: string; body?: string; json?: boolean },
    consume: (response: Dispatcher.ResponseData) => Promise<T>,
    allowRetry: boolean,
    forceStart = false,
  ): Promise<T> {
    const slot = await this.acquireSlot(forceStart);
    let released = false;
    const release = (outcome: {
      cookie?: string;
      dead?: boolean;
      ok?: boolean;
      broken?: string;
    }) => {
      if (released) return;
      released = true;
      this.releaseSlot(slot, outcome);
    };

    const headers: Record<string, string> = { authorization: this.authHeader };
    if (options.json) headers["content-type"] = "application/json";
    if (slot.kind === "session") headers.cookie = slot.session.cookie;
    if (slot.kind === "start") headers.IBSession = "start";

    let response: Dispatcher.ResponseData;
    try {
      response = await this.agent.request({
        origin: this.originUrl,
        path,
        method: options.method ?? "GET",
        headers,
        body: options.body,
        headersTimeout: this.timeout,
        bodyTimeout: this.timeout,
      });
    } catch (e) {
      release({ broken: networkErrorCode(e) ?? (e instanceof Error ? e.name : "ошибка") });
      throw this.toConnectionError(e, path);
    }

    const cookie = sessionCookieFrom(response.headers);

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errorBody = await this.readErrorBody(response);
      const noSession = detectNoSession(response.statusCode, errorBody.text);
      if (noSession) {
        release({ dead: slot.kind === "session" });
        // «Сеанс завершён» повторяем только для запроса в сеансе по cookie: без
        // cookie обработчик мог уже отработать (сеанс удалён во время запроса), и
        // повтор исполнил бы вызов дважды. «Нет заголовка» — до обработчика всегда
        const retryable = noSession === "gone" ? slot.kind === "session" : slot.kind !== "start";
        if (this.management === "auto" && !this.closing && allowRetry && retryable) {
          if (slot.kind === "none") {
            // Сервис перевели в reuseSessions=use: дальше — с сеансами
            this.mode = "unknown";
          }
          logger.info(
            `Сеанс 1С ${noSession === "gone" ? "завершён" : "не принят"} ` +
              `(HTTP ${response.statusCode}) — запрос повторяется с новым сеансом: user=${this.login}` +
              `${slot.kind === "session" ? ` сеанс=${slot.session.tag}` : ""}`,
          );
          return this.executeAttempt(path, options, consume, false, true);
        }
        throw this.toHttpError(response.statusCode, errorBody, noSession);
      }
      release({ cookie });
      if (
        (response.statusCode === 401 || response.statusCode === 403) &&
        path !== this.healthPath
      ) {
        // На рабочем запросе (не проверке входа): пароль сменили или учётку
        // заблокировали, пока токен ещё жив
        logger.warning(
          `1С отказала в доступе на рабочем запросе: user=${this.login} HTTP ${response.statusCode}`,
        );
      }
      throw this.toHttpError(response.statusCode, errorBody);
    }

    try {
      return await consume(response);
    } finally {
      release({ cookie, ok: true });
    }
  }

  private toConnectionError(e: unknown, path: string): unknown {
    const code = networkErrorCode(e);
    if (!code) return e;
    // Адрес сервера — во внутренние подробности, наружу только код ошибки
    const detail = `${this.originUrl}${path}: ${e instanceof Error ? e.message : String(e)}`;
    logger.warning(`Нет связи с 1С [${detail}]`);
    return new OneCConnectionError(
      code,
      `Нет связи с 1С (${code})`,
      hintForConnectionCode(code),
      detail,
    );
  }

  private async readErrorBody(
    response: Dispatcher.ResponseData,
  ): Promise<{ text: string; contentType: string }> {
    let text = "";
    try {
      text = await readBodyCapped(response.body, MAX_ERROR_BODY_BYTES);
    } catch {
      // тело недоступно — остаётся только код статуса
    }
    return { text, contentType: String(response.headers["content-type"] ?? "") };
  }

  /**
   * Строит ошибку по не-2xx ответу: без тела причину сбоя (например, страницу
   * IIS с кодом 0x80004005) не увидеть.
   */
  private toHttpError(
    status: number,
    errorBody: { text: string; contentType: string },
    noSession?: NoSessionKind,
  ): OneCHttpError {
    const { summary, detail, iisModule } = describeErrorBody(errorBody.contentType, errorBody.text);
    const message = summary ? `HTTP ${status}: ${summary}` : `HTTP ${status}`;

    // 4xx — штатные отказы (логируются вызывающим кодом); 5xx — сбой на стороне 1С
    if (status >= 500) {
      logger.warning(`1С ответила ${message}${detail ? ` [${detail}]` : ""}`);
    }
    const hint = noSession
      ? hintForNoSession(noSession, this.management)
      : hintForHttpStatus(status, iisModule);
    return new OneCHttpError(status, message, hint, detail || undefined);
  }

  async checkHealth(): Promise<boolean> {
    logger.debug(`Запрос состояния здоровья: ${this.serviceBaseUrl}/health`);

    const json = await this.execute(this.healthPath, {}, async (response) => {
      const text = await response.body.text();
      return JSON.parse(text) as Record<string, unknown>;
    });
    if (json.status === "ok") {
      logger.debug("Сервис 1С доступен и здоров (статус OK).");
      return true;
    }

    throw new Error(`1C service reported not healthy: ${JSON.stringify(json)}`);
  }

  private nextRpcId(): number {
    return ++this.rpcIdCounter;
  }

  async callRpc(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const rpcRequest: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: this.nextRpcId(),
      method,
      params,
    };

    logger.debug(`JSON-RPC запрос: ${method}`);

    const text = await this.execute(
      this.rpcPath,
      { method: "POST", body: JSON.stringify(rpcRequest), json: true },
      (response) => response.body.text(),
    );

    let rpcResponse: JsonRpcResponse;
    try {
      rpcResponse = JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw new Error(`Невалидный JSON-ответ от 1С (${text.slice(0, 200)})`);
    }

    if (rpcResponse.error) {
      throw new Error(`JSON-RPC ошибка ${rpcResponse.error.code}: ${rpcResponse.error.message}`);
    }

    return rpcResponse.result ?? {};
  }

  async initialize(clientInfo?: {
    name: string;
    version: string;
  }): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    if (clientInfo) {
      params.clientInfo = clientInfo;
    }
    return this.callRpc("initialize", params);
  }

  async listTools(cursor?: string): Promise<{ tools: Tool[]; nextCursor?: string }> {
    const params: Record<string, unknown> = {};
    if (cursor) params.cursor = cursor;

    const result = await this.callRpc("tools/list", params);
    const toolsData = (result.tools as Tool[]) ?? [];

    return {
      tools: toolsData.map((t) => ({
        ...t,
        description: t.description ?? "",
        inputSchema: t.inputSchema ?? {},
      })),
      nextCursor: result.nextCursor as string | undefined,
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: ContentItem[]; isError: boolean }> {
    const result = await this.callRpc("tools/call", {
      name,
      arguments: args,
    });

    const content: ContentItem[] = [];
    if (Array.isArray(result.content)) {
      for (const item of result.content as ContentItem[]) {
        if (item.type === "text") {
          content.push({ type: "text", text: item.text ?? "" });
        } else if (item.type === "image") {
          content.push({
            type: "image",
            data: item.data ?? "",
            mimeType: item.mimeType ?? "image/png",
          });
        } else {
          logger.warning(`Неизвестный тип контента: ${item.type}, обрабатываем как текст`);
          content.push({ type: "text", text: item.text ?? JSON.stringify(item) });
        }
      }
    }

    return { content, isError: (result.isError as boolean) ?? false };
  }

  async listResources(cursor?: string): Promise<{ resources: Resource[]; nextCursor?: string }> {
    const params: Record<string, unknown> = {};
    if (cursor) params.cursor = cursor;

    const result = await this.callRpc("resources/list", params);
    const resourcesData = (result.resources as Resource[]) ?? [];

    return {
      resources: resourcesData.map((r) => ({
        ...r,
        name: r.name ?? "",
        description: r.description ?? "",
      })),
      nextCursor: result.nextCursor as string | undefined,
    };
  }

  async readResource(uri: string): Promise<ResourceContent[]> {
    const result = await this.callRpc("resources/read", { uri });

    const contents: ResourceContent[] = [];
    if (Array.isArray(result.contents)) {
      for (const item of result.contents as ResourceContent[]) {
        if (item.text !== undefined) {
          contents.push({
            uri: item.uri ?? uri,
            mimeType: item.mimeType ?? "text/plain",
            text: item.text,
          });
        } else if (item.blob !== undefined) {
          contents.push({
            uri: item.uri ?? uri,
            mimeType: item.mimeType ?? "application/octet-stream",
            blob: item.blob,
          });
        } else {
          contents.push({
            uri: item.uri ?? uri,
            mimeType: "text/plain",
            text: `Unknown resource content format: ${JSON.stringify(item)}`,
          });
        }
      }
    } else {
      contents.push({
        uri,
        mimeType: "application/json",
        text: JSON.stringify(result),
      });
    }

    return contents;
  }

  async listPrompts(cursor?: string): Promise<{ prompts: Prompt[]; nextCursor?: string }> {
    const params: Record<string, unknown> = {};
    if (cursor) params.cursor = cursor;

    const result = await this.callRpc("prompts/list", params);
    const promptsData = (result.prompts as Prompt[]) ?? [];

    return {
      prompts: promptsData.map((p) => ({
        ...p,
        description: p.description ?? "",
        arguments: (p.arguments ?? []).map((a) => ({
          ...a,
          description: a.description ?? "",
          required: a.required ?? false,
        })),
      })),
      nextCursor: result.nextCursor as string | undefined,
    };
  }

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
  ): Promise<{ description: string; messages: PromptMessage[] }> {
    const result = await this.callRpc("prompts/get", {
      name,
      arguments: args,
    });

    const messages: PromptMessage[] = [];
    if (Array.isArray(result.messages)) {
      for (const msg of result.messages as Array<Record<string, unknown>>) {
        const msgContent = msg.content as Record<string, unknown> | undefined;
        messages.push({
          role: (msg.role as string) ?? "user",
          content: {
            type: "text",
            text: (msgContent?.text as string) ?? "",
          },
        });
      }
    }

    return {
      description: (result.description as string) ?? "",
      messages,
    };
  }

  /**
   * Скачать файл из 1С через бинарный endpoint MCP HTTP-сервиса.
   * Файл стримится напрямую на диск, минуя JSON-RPC и base64.
   *
   * При заданном allowedDir запись ограничена этим каталогом: destPath
   * (в том числе относительный) разрешается относительно него, а выход
   * за его пределы отвергается. Без allowedDir destPath используется
   * как есть (доверенный локальный запуск).
   */
  async downloadFile(
    fileRefId: string,
    destPath?: string,
    allowedDir?: string,
  ): Promise<{ path: string; size: number; mimeType: string; filename: string }> {
    // Идентификатор — один сегмент пути: «.», «..» и разделители вывели бы запрос
    // за пределы /files, если веб-сервер перед 1С декодирует %2F
    if (
      typeof fileRefId !== "string" ||
      !fileRefId ||
      /^\.+$/.test(fileRefId) ||
      /[/\\]/.test(fileRefId)
    ) {
      throw new Error(`Недопустимый file_id: ${sanitizeForLog(String(fileRefId), 80)}`);
    }
    const filePath = `${this.rpcPath.replace(/\/rpc$/, "")}/files/${encodeURIComponent(fileRefId)}`;

    logger.debug(`Скачивание файла: ${fileRefId}`);

    // Общий путь запросов: cookie сеанса, восстановление после потери сеанса и
    // ошибка 1С в виде OneCHttpError со сводкой и подсказкой, а не сырым телом
    return this.execute(filePath, {}, async (response) => {
      const contentDisposition = response.headers["content-disposition"] as string | undefined;
      const mimeType = (response.headers["content-type"] as string) ?? "application/octet-stream";
      const contentLength = parseInt((response.headers["content-length"] as string) ?? "0", 10);

      let filename = fileRefId;
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="([^"]+)"/);
        if (match?.[1]) {
          filename = match[1];
        }
      }
      // Санитизация: только базовое имя — Content-Disposition приходит извне
      // и не должен управлять каталогом записи (path traversal)
      filename = basename(filename.replace(/\\/g, "/"));
      if (!filename || filename === "." || filename === "..") {
        filename = fileRefId;
      }

      let outputPath: string;
      if (allowedDir) {
        const dir = resolve(allowedDir);
        outputPath = destPath ? resolve(dir, destPath) : join(dir, filename);
        const rel = relative(dir, outputPath);
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
          await response.body.dump();
          throw new Error(
            `Destination path is outside of the allowed directory: ${destPath ?? filename}`,
          );
        }
        await mkdir(dirname(outputPath), { recursive: true });
      } else if (destPath) {
        outputPath = destPath;
      } else {
        const tempDir = join(tmpdir(), "mcp-files");
        await mkdir(tempDir, { recursive: true });
        outputPath = join(tempDir, filename);
      }

      const fileStream = createWriteStream(outputPath);
      await pipeline(Readable.from(response.body), fileStream);

      const size = contentLength || fileStream.bytesWritten;

      logger.debug(`Файл сохранен: ${outputPath} (${size} bytes)`);

      return { path: outputPath, size, mimeType, filename };
    });
  }

  /**
   * Закрытие: новые запросы и повторы запрещаются, запросы в полёте
   * дожидаются, затем все сеансы 1С завершаются `IBSession: finish` — иначе
   * они висели бы до истечения и держали лицензии.
   */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    for (const waiter of this.slotWaiters.splice(0)) {
      waiter.reject(new Error("OneCClient уже закрыт"));
    }
    this.closePromise = (async () => {
      if (this.inFlight > 0) {
        await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
      }
      for (const session of [...this.sessions]) {
        this.retire(session, "закрытие клиента");
      }
      await Promise.allSettled([...this.pendingFinishes]);
      await this.agent.close();
      logger.debug("Соединение с 1С закрыто");
    })();
    return this.closePromise;
  }
}
