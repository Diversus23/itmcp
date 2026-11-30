/**
 * Простой логгер с уровнями, выводящий в stderr (чтобы не мешать stdio MCP).
 */

const LEVELS = { DEBUG: 0, INFO: 1, WARNING: 2, ERROR: 3 } as const;
type LogLevel = keyof typeof LEVELS;

let currentLevel: LogLevel = "INFO";

export function setLogLevel(level: string): void {
  const upper = level.toUpperCase() as LogLevel;
  if (upper in LEVELS) {
    currentLevel = upper;
  }
}

/**
 * Форматирует ошибку с сохранением stack trace.
 */
export function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? `${err.name}: ${err.message}`;
  }
  return String(err);
}

/**
 * Значение, присланное клиентом (clientInfo, User-Agent, имя инструмента), в строку лога:
 * без переводов строк и управляющих символов — иначе клиент мог бы подделать
 * соседние строки лога, — и с ограничением длины.
 */
export function sanitizeForLog(value: string | number | undefined | null, maxLength = 200): string {
  if (value === undefined || value === null) return "-";
  let text = "";
  for (const ch of String(value)) {
    const code = ch.charCodeAt(0);
    text += code < 0x20 || code === 0x7f ? " " : ch;
  }
  text = text.trim();
  if (!text) return "-";
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * Идентификатор MCP-сессии в логе: первые 8 символов. Полный идентификатор вместе
 * с токеном открывает сессию, поэтому целиком в лог не пишется.
 */
export function shortSessionId(id: string | undefined): string {
  return id ? id.slice(0, 8) : "-";
}

function log(level: LogLevel, module: string, message: string): void {
  if (LEVELS[level] < LEVELS[currentLevel]) return;
  const ts = new Date().toISOString();
  process.stderr.write(`${ts} - ${module} - ${level} - ${message}\n`);
}

export function createLogger(module: string) {
  return {
    debug: (msg: string) => log("DEBUG", module, msg),
    info: (msg: string) => log("INFO", module, msg),
    warning: (msg: string) => log("WARNING", module, msg),
    error: (msg: string, err?: unknown) => {
      if (err !== undefined) {
        log("ERROR", module, `${msg}: ${formatError(err)}`);
      } else {
        log("ERROR", module, msg);
      }
    },
  };
}
