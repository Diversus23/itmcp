/**
 * Простой логгер с уровнями, выводящий в stderr (чтобы не мешать stdio MCP) и,
 * если задан каталог, в суточные файлы с ограниченным сроком хранения.
 */

import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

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
 * Символ, которому не место в строке лога: управляющие C0/C1, DEL и Unicode-разрывы
 * строк (NEL U+0085, LS U+2028, PS U+2029) — редакторы и splitlines() видят в них
 * конец строки, а CSI U+009B управляет терминалом при docker logs / tail.
 */
function isUnsafeLogChar(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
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
    text += isUnsafeLogChar(code) ? " " : ch;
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

/**
 * Одна запись — одна строка, начинающаяся с метки времени. В сообщение попадают
 * значения от клиента (логин, имя инструмента, тело ошибки 1С); если где-то не
 * вызвали sanitizeForLog, перевод строки не должен создать поддельную запись.
 * ERROR сохраняет многострочный стек, но продолжение идёт с отступом.
 */
function toRecordText(level: LogLevel, message: string): string {
  let text = "";
  for (const ch of message.replace(/\r\n?/g, "\n")) {
    const code = ch.charCodeAt(0);
    text += ch !== "\n" && isUnsafeLogChar(code) ? " " : ch;
  }
  return level === "ERROR" ? text.replace(/\n/g, "\n    ") : text.replace(/\n/g, " ⏎ ");
}

// --- Суточные файлы ---

const FILE_PATTERN = /^mcp-(\d{4}-\d{2}-\d{2})\.log$/;
const DAY_MS = 86_400_000;
/**
 * Потолок файла за сутки: поток мусорных запросов (каждый даёт WARNING) не должен
 * заполнить том, на котором лежит и снапшот OAuth2-токенов.
 */
const DEFAULT_MAX_BYTES_PER_DAY = 50 * 1024 * 1024;

interface FileLogState {
  dir: string;
  retentionDays: number;
  maxBytesPerDay: number;
  /** Сутки (UTC, YYYY-MM-DD) открытого файла. */
  day: string;
  fd: number;
  /** Записано в файл текущих суток (с учётом записанного до перезапуска). */
  bytes: number;
  /** Лимит суток исчерпан, отметка уже записана. */
  capped: boolean;
}

let fileLog: FileLogState | null = null;

/**
 * Удаляет файлы лога старше срока хранения; чужие файлы каталога не трогает.
 * Сбой удаления (права, занятый файл) не мешает записи — только сообщение в stderr.
 */
function pruneOldFiles(dir: string, retentionDays: number, today: string): void {
  const cutoff = new Date(Date.parse(`${today}T00:00:00.000Z`) - retentionDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = FILE_PATTERN.exec(name);
    if (!m?.[1] || m[1] >= cutoff) continue;
    try {
      unlinkSync(join(dir, name));
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      process.stderr.write(
        `${new Date().toISOString()} - logger - WARNING - Не удалось удалить старый файл лога ${name}: ${reason}\n`,
      );
    }
  }
}

function openDay(dir: string, day: string): { fd: number; bytes: number } {
  // 0o600: в логе логины и IP сотрудников
  const fd = openSync(join(dir, `mcp-${day}.log`), "a", 0o600);
  return { fd, bytes: fstatSync(fd).size };
}

/**
 * Включает запись лога в каталог `dir`: файл на сутки (UTC, как метки времени
 * записей), файлы старше `retentionDays` суток удаляются при включении и при
 * смене суток. Запись синхронная: строка не теряется при аварийном завершении.
 */
export function configureFileLog(options: {
  dir: string;
  retentionDays: number;
  /** Потолок файла за сутки, байт; по умолчанию 50 МБ. */
  maxBytesPerDay?: number;
}): void {
  closeFileLog();
  const day = new Date().toISOString().slice(0, 10);
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  pruneOldFiles(options.dir, options.retentionDays, day);
  fileLog = {
    dir: options.dir,
    retentionDays: options.retentionDays,
    maxBytesPerDay: options.maxBytesPerDay ?? DEFAULT_MAX_BYTES_PER_DAY,
    day,
    ...openDay(options.dir, day),
    capped: false,
  };
}

export function closeFileLog(): void {
  if (!fileLog) return;
  try {
    closeSync(fileLog.fd);
  } catch {
    // уже закрыт
  }
  fileLog = null;
}

function writeToFile(line: string, ts: string): void {
  const state = fileLog;
  if (!state) return;
  try {
    const day = ts.slice(0, 10);
    if (day !== state.day) {
      closeSync(state.fd);
      Object.assign(state, { day, capped: false }, openDay(state.dir, day));
      pruneOldFiles(state.dir, state.retentionDays, day);
    }
    if (state.capped) return;
    const size = Buffer.byteLength(line);
    if (state.bytes + size > state.maxBytesPerDay) {
      // Одна отметка на сутки; дальше до смены суток — только stderr (docker logs)
      state.capped = true;
      writeSync(
        state.fd,
        `${ts} - logger - WARNING - Достигнут суточный лимит файла лога (${state.maxBytesPerDay} байт): ` +
          "записи до конца суток только в docker logs\n",
      );
      return;
    }
    writeSync(state.fd, line);
    state.bytes += size;
  } catch (e) {
    // Диск заполнен, каталог удалён: дальше — только stderr, процесс не падает
    fileLog = null;
    const reason = e instanceof Error ? e.message : String(e);
    process.stderr.write(`${ts} - logger - ERROR - Запись лога в файл отключена: ${reason}\n`);
  }
}

function log(level: LogLevel, module: string, message: string): void {
  if (LEVELS[level] < LEVELS[currentLevel]) return;
  const ts = new Date().toISOString();
  const line = `${ts} - ${module} - ${level} - ${toRecordText(level, message)}\n`;
  process.stderr.write(line);
  writeToFile(line, ts);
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
