import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeFileLog, configureFileLog, createLogger, setLogLevel } from "../src/logger.js";

/** Перехватывает stderr на время fn и возвращает записанное. */
function capture(level: string, fn: () => void): string {
  setLogLevel(level);
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    fn();
    return spy.mock.calls.map((c) => String(c[0])).join("");
  } finally {
    spy.mockRestore();
  }
}

describe("logger — целостность записей", () => {
  afterEach(() => setLogLevel("ERROR"));

  const forged = "x\n2026-01-01T00:00:00.000Z - main - INFO - подделка\r\nеще";

  it("WARNING/INFO: перевод строки в сообщении не создаёт новую запись", () => {
    const out = capture("DEBUG", () => {
      const log = createLogger("t");
      log.warning(`логин ${forged}`);
      log.info(`логин ${forged}`);
    });
    const lines = out.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T.* - t - (WARNING|INFO) - /);
  });

  it("ERROR со стеком: продолжение записи с отступом, а не с начала строки", () => {
    const out = capture("ERROR", () => {
      createLogger("t").error(`сбой ${forged}`, new Error("boom"));
    });
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/ - t - ERROR - /);
    for (const line of lines.slice(1)) expect(line).toMatch(/^\s/);
  });

  it("управляющие символы (кроме перевода строки) заменяются", () => {
    const out = capture("INFO", () => createLogger("t").info("a\u0007b\u001b[31mc"));
    expect([...out].some((ch) => ch === "\u0007" || ch === "\u001b")).toBe(false);
  });

  it("Unicode-разрывы строк (NEL, LS, PS) и C1-управляющие тоже заменяются", () => {
    const out = capture("INFO", () => createLogger("t").info("a\u0085b\u2028c\u2029d\u009be"));
    expect([...out].some((ch) => "\u0085\u2028\u2029\u009b".includes(ch))).toBe(false);
  });
});

describe("logger — суточные файлы с ограниченным сроком хранения", () => {
  let dir: string;
  const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mcp-logs-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    closeFileLog();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setLogLevel("ERROR");
    await rm(dir, { recursive: true, force: true });
  });

  it("записи уровня не ниже текущего пишутся в файл текущих суток (UTC) и в stderr", async () => {
    vi.setSystemTime(day("2026-12-01"));
    setLogLevel("INFO");
    configureFileLog({ dir, retentionDays: 60 });
    const log = createLogger("t");
    log.debug("не попадёт");
    log.warning("попадёт");
    const text = await readFile(join(dir, "mcp-2026-12-01.log"), "utf8");
    expect(text.endsWith(" - t - WARNING - попадёт\n")).toBe(true);
    expect(text).not.toContain("не попадёт");
  });

  it("смена суток открывает новый файл", async () => {
    vi.setSystemTime(day("2026-12-01"));
    setLogLevel("INFO");
    configureFileLog({ dir, retentionDays: 60 });
    const log = createLogger("t");
    log.info("первый");
    vi.setSystemTime(day("2026-12-02"));
    log.info("второй");
    expect(await readFile(join(dir, "mcp-2026-12-01.log"), "utf8")).toContain("первый");
    expect(await readFile(join(dir, "mcp-2026-12-02.log"), "utf8")).toContain("второй");
  });

  it("файлы старше срока удаляются при старте и при смене суток; чужие файлы не трогаются", async () => {
    await writeFile(join(dir, "mcp-2026-09-30.log"), "old");
    await writeFile(join(dir, "mcp-2026-10-02.log"), "keep");
    await writeFile(join(dir, "notes.txt"), "foreign");
    vi.setSystemTime(day("2026-12-01"));
    configureFileLog({ dir, retentionDays: 60 });
    // 2026-12-01 минус 60 суток = 2026-10-02: этот файл ещё хранится
    expect((await readdir(dir)).sort()).toEqual([
      "mcp-2026-10-02.log",
      "mcp-2026-12-01.log",
      "notes.txt",
    ]);

    vi.setSystemTime(day("2026-12-02"));
    setLogLevel("INFO");
    createLogger("t").info("новые сутки");
    expect(await readdir(dir)).not.toContain("mcp-2026-10-02.log");
  });

  it("суточный лимит размера: после него в файл пишется одна отметка, stderr продолжает работать", async () => {
    vi.setSystemTime(day("2026-12-01"));
    setLogLevel("INFO");
    configureFileLog({ dir, retentionDays: 60, maxBytesPerDay: 1000 });
    const log = createLogger("t");
    for (let i = 0; i < 50; i++) log.info(`запись ${i} ${"x".repeat(50)}`);
    const text = await readFile(join(dir, "mcp-2026-12-01.log"), "utf8");
    expect(Buffer.byteLength(text)).toBeLessThan(1400);
    expect(text.match(/суточный лимит/g)).toHaveLength(1);

    // Новые сутки — лимит заново
    vi.setSystemTime(day("2026-12-02"));
    log.info("новые сутки");
    expect(await readFile(join(dir, "mcp-2026-12-02.log"), "utf8")).toContain("новые сутки");
  });

  it("сбой удаления старого файла не отключает запись в файл", async () => {
    // Каталог с именем файла лога: unlink на нём падает
    await mkdir(join(dir, "mcp-2020-01-01.log"));
    vi.setSystemTime(day("2026-12-01"));
    setLogLevel("INFO");
    expect(() => configureFileLog({ dir, retentionDays: 60 })).not.toThrow();
    createLogger("t").info("пишется");
    expect(await readFile(join(dir, "mcp-2026-12-01.log"), "utf8")).toContain("пишется");
  });

  it("ошибка записи в файл не роняет логирование в stderr", async () => {
    vi.setSystemTime(day("2026-12-01"));
    setLogLevel("INFO");
    configureFileLog({ dir, retentionDays: 60 });
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "теперь это файл, а не каталог");
    vi.setSystemTime(day("2026-12-02"));
    expect(() => createLogger("t").info("после сбоя")).not.toThrow();
    const calls = (process.stderr.write as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls.some((c) => String(c[0]).includes("после сбоя"))).toBe(true);
    await rm(dir, { force: true });
  });
});
