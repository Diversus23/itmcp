/**
 * Конфигурация MCP-прокси сервера.
 */

import { createRequire } from "node:module";
import { z } from "zod";

const require = createRequire(import.meta.url);
export const { version: PACKAGE_VERSION } = require("../package.json") as { version: string };

const configSchema = z.object({
  // Настройки сервера
  host: z.string().default("127.0.0.1"),
  port: z.coerce.number().int().min(1).max(65535).default(8000),

  // Настройки подключения к 1С
  onecUrl: z.url(),
  onecUsername: z.string().optional(),
  onecPassword: z.string().default(""),
  onecServiceRoot: z.string().default("mcp"),
  onecTimeout: z.coerce.number().int().min(1000).default(120_000),
  /**
   * Управление сеансами 1С: auto — первый запрос без свободного сеанса несёт
   * `IBSession: start`; если публикация выдаёт cookie ibsession (reuseSessions=use),
   * запросы идут в этом сеансе, иначе (AutoUse/DontUse) — как раньше.
   * off — заголовки управления сеансами не отправляются никогда.
   */
  onecSessionManagement: z.enum(["auto", "off"]).default("auto"),
  /**
   * Максимум одновременных сеансов 1С на одну MCP-сессию. 1С выполняет запросы
   * одного сеанса последовательно, поэтому параллельным вызовам нужны разные.
   */
  onecSessionPoolSize: z.coerce.number().int().min(1).max(32).default(4),
  /**
   * Максимальный возраст сеанса 1С (мс): после него сеанс закрывается и
   * открывается заново с проверкой учётки — блокировка пользователя и смена
   * пароля в 1С вступают в силу не позже этого срока.
   */
  onecSessionMaxAgeMs: z.coerce.number().int().min(1000).default(900_000),

  // Настройки MCP
  serverName: z.string().default("Управление IT-отделом 8 MCP"),
  serverVersion: z.string().default(PACKAGE_VERSION),
  /**
   * TTL HTTP-сессии /mcp без активности (мс). Сессия с открытым SSE-стримом
   * считается активной и по TTL не вычищается.
   */
  sessionTtlMs: z.coerce.number().int().min(1000).default(86_400_000),
  /**
   * Максимум одновременных HTTP-сессий /mcp; при превышении вытесняется
   * самая старая неактивная сессия (защита памяти от initialize-штормов).
   */
  maxSessions: z.coerce.number().int().min(1).default(1000),
  /**
   * Белый каталог для инструмента save_file. Если задан — файлы пишутся
   * только внутрь него. В HTTP-режиме без настройки используется
   * служебный каталог во временной директории.
   */
  saveFileDir: z.string().optional(),

  // Настройки логирования
  logLevel: z.enum(["DEBUG", "INFO", "WARNING", "ERROR"]).default("INFO"),
  /**
   * Каталог суточных файлов лога (`mcp-YYYY-MM-DD.log`) в дополнение к stderr.
   * Не задан — только stderr. В Docker-образе — /app/data/logs (том переживает деплой).
   */
  logDir: z.string().optional(),
  /** Сколько суток хранить файлы лога; старые удаляются при старте и смене суток. */
  logRetentionDays: z.coerce.number().int().min(1).default(60),

  // Настройки безопасности
  corsOrigins: z.array(z.string()).default(["*"]),
  /**
   * Белый список значений Host-заголовка (без порта) — защита от DNS
   * rebinding для локальных запусков без авторизации. Пустой список —
   * проверка отключена.
   */
  allowedHosts: z.array(z.string()).default([]),

  // Настройки авторизации OAuth2
  authMode: z.enum(["none", "oauth2"]).default("none"),
  publicUrl: z.string().optional(),
  oauth2CodeTtl: z.coerce.number().int().default(120),
  oauth2AccessTtl: z.coerce.number().int().default(3600),
  oauth2RefreshTtl: z.coerce.number().int().default(1209600),
  /**
   * Дополнительные разрешённые адреса возврата OAuth2 (redirect_uri) сверх
   * встроенного списка: домен (только https, точное совпадение), `*.домен`
   * (поддомены), `схема:` (приложение со своей схемой) или `*` — без проверки.
   */
  oauth2AllowedRedirects: z.array(z.string()).default([]),
  /** Путь к JSON-снапшоту OAuth2-токенов; если не задан — токены только в памяти. */
  oauth2StorePath: z.string().optional(),
  /** Окно идемпотентности при ротации refresh-токена (мс). */
  oauth2RefreshGraceMs: z.coerce.number().int().min(0).default(300_000),
  /**
   * Строгий режим RFC 6819: отзывать всю семью токенов при повторном
   * использовании refresh-токена после grace-window. По умолчанию выключен —
   * MCP-клиенты с несколькими параллельными сессиями (Claude Code) штатно
   * опаздывают с ротацией, и отзыв семьи разлогинивает все сессии разом.
   */
  oauth2RevokeOnReuse: z
    .string()
    .optional()
    .transform((v) => v !== undefined && ["true", "1", "yes", "on"].includes(v.toLowerCase())),

  // Защита от перебора паролей (rate limiting на /authorize и /token)
  /** Неудачных попыток до блокировки; 0 — отключить rate limiting. */
  authRateLimitMaxAttempts: z.coerce.number().int().min(0).default(5),
  /** Окно накопления неудачных попыток (мс). */
  authRateLimitWindowMs: z.coerce.number().int().min(1000).default(900_000),
  /** Базовая длительность блокировки (мс); удваивается при повторных сериях. */
  authRateLimitBlockMs: z.coerce.number().int().min(1000).default(60_000),
  /**
   * Учитывать ли IP клиента при подсчёте неудачных попыток. Отключайте
   * ("false"/"0") только там, где все клиенты видны с одного адреса
   * (Docker Desktop, прокси без X-Forwarded-For) — останется учёт по логину.
   */
  authRateLimitByIp: z
    .string()
    .optional()
    .transform((v) => v === undefined || !["false", "0", "no", "off"].includes(v.toLowerCase())),

  /**
   * Значение для express "trust proxy": true, число хопов или строка
   * ("loopback", список IP). Обязателен за reverse proxy, иначе rate limiting
   * по IP будет считать все запросы пришедшими с адреса прокси.
   */
  trustProxy: z
    .string()
    .optional()
    .transform((v): boolean | number | string | undefined => {
      if (v === undefined) return undefined;
      if (v === "true") return true;
      if (/^\d+$/.test(v)) return Number(v);
      return v;
    }),
});

export type Config = z.infer<typeof configSchema>;

/**
 * Чтение переменной окружения с префиксом MCP_.
 */
function env(key: string): string | undefined {
  return process.env[`MCP_${key}`];
}

/**
 * Список из переменной окружения: JSON-массив или значения через запятую.
 * Пустая или отсутствующая переменная — undefined (значение по умолчанию).
 */
function parseList(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // не JSON — список через запятую
  }
  return raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Получить конфигурацию из переменных окружения.
 */
export function getConfig(): Config {
  let corsOrigins: string[] = ["*"];
  const corsRaw = env("CORS_ORIGINS");
  if (corsRaw) {
    try {
      corsOrigins = JSON.parse(corsRaw);
    } catch {
      corsOrigins = [corsRaw];
    }
  }

  let allowedHosts: string[] = [];
  const hostsRaw = env("ALLOWED_HOSTS");
  if (hostsRaw) {
    try {
      allowedHosts = JSON.parse(hostsRaw);
    } catch {
      allowedHosts = [hostsRaw];
    }
  }

  const allowedRedirects = parseList(env("OAUTH2_ALLOWED_REDIRECTS"));

  const raw = {
    host: env("HOST"),
    port: env("PORT"),
    onecUrl: env("ONEC_URL"),
    onecUsername: env("ONEC_USERNAME"),
    onecPassword: env("ONEC_PASSWORD"),
    onecServiceRoot: env("ONEC_SERVICE_ROOT"),
    onecTimeout: env("ONEC_TIMEOUT"),
    onecSessionManagement: env("ONEC_SESSION_MANAGEMENT"),
    onecSessionPoolSize: env("ONEC_SESSION_POOL_SIZE"),
    onecSessionMaxAgeMs: env("ONEC_SESSION_MAX_AGE_MS"),
    serverName: env("SERVER_NAME"),
    serverVersion: undefined,
    sessionTtlMs: env("SESSION_TTL_MS"),
    maxSessions: env("MAX_SESSIONS"),
    saveFileDir: env("SAVE_FILE_DIR"),
    logLevel: env("LOG_LEVEL"),
    logDir: env("LOG_DIR") || undefined,
    logRetentionDays: env("LOG_RETENTION_DAYS"),
    corsOrigins,
    allowedHosts,
    authMode: env("AUTH_MODE"),
    publicUrl: env("PUBLIC_URL"),
    oauth2CodeTtl: env("OAUTH2_CODE_TTL"),
    oauth2AccessTtl: env("OAUTH2_ACCESS_TTL"),
    oauth2RefreshTtl: env("OAUTH2_REFRESH_TTL"),
    oauth2AllowedRedirects: allowedRedirects,
    oauth2StorePath: env("OAUTH2_STORE_PATH"),
    oauth2RefreshGraceMs: env("OAUTH2_REFRESH_GRACE_MS"),
    oauth2RevokeOnReuse: env("OAUTH2_REVOKE_ON_REUSE"),
    authRateLimitMaxAttempts: env("AUTH_RATE_LIMIT_MAX_ATTEMPTS"),
    authRateLimitWindowMs: env("AUTH_RATE_LIMIT_WINDOW_MS"),
    authRateLimitBlockMs: env("AUTH_RATE_LIMIT_BLOCK_MS"),
    authRateLimitByIp: env("AUTH_RATE_LIMIT_BY_IP"),
    trustProxy: env("TRUST_PROXY"),
  };

  // Удаляем undefined значения, чтобы zod использовал defaults
  const cleaned = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined));

  return configSchema.parse(cleaned);
}
