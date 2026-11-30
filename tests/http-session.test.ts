/**
 * Интеграционные тесты жизненного цикла сессий Streamable HTTP на /mcp.
 *
 * Поднимается мок 1С (health + JSON-RPC) и реальный HTTP-сервер приложения
 * на эфемерном порту. Проверяется спецификация MCP: 404 для неизвестных
 * сессий, прозрачная переинициализация и то, что открытый SSE-стрим
 * удерживает сессию от вычистки по TTL.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHttpApp, isMcpPath, type HttpAppHandle } from "../src/http-server.js";
import { setLogLevel } from "../src/logger.js";
import type { Config } from "../src/config.js";
import { startOneCMock, type OneCMock } from "./onec-mock.js";

// --- Мок 1С ---

let onecServer: Server;
let onecUrl: string;

// --- Приложение ---

let handle: HttpAppHandle;
let appServer: Server;
let baseUrl: string;

const SESSION_TTL_MS = 200; // маленький TTL, чтобы тесты не ждали минуты

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: "127.0.0.1",
    port: 0,
    onecUrl,
    onecUsername: "admin",
    onecPassword: "pass",
    onecServiceRoot: "mcp",
    onecTimeout: 5000,
    onecSessionManagement: "auto",
    onecSessionPoolSize: 4,
    onecSessionMaxAgeMs: 900_000,
    serverName: "test-mcp",
    serverVersion: "0.0.0",
    logLevel: "ERROR",
    logDir: undefined,
    logRetentionDays: 60,
    corsOrigins: ["*"],
    authMode: "none",
    publicUrl: undefined,
    oauth2CodeTtl: 120,
    oauth2AccessTtl: 3600,
    oauth2RefreshTtl: 1209600,
    oauth2StorePath: undefined,
    oauth2RefreshGraceMs: 60_000,
    oauth2AllowedRedirects: [],
    authRateLimitMaxAttempts: 5,
    authRateLimitWindowMs: 900_000,
    authRateLimitBlockMs: 60_000,
    authRateLimitByIp: true,
    trustProxy: undefined,
    sessionTtlMs: SESSION_TTL_MS,
    maxSessions: 1000,
    saveFileDir: undefined,
    allowedHosts: [],
    ...overrides,
  };
}

/** Поднимает отдельный экземпляр приложения на эфемерном порту. */
async function startApp(
  overrides: Partial<Config>,
): Promise<{ handle: HttpAppHandle; server: Server; port: number; stop: () => Promise<void> }> {
  const h = await createHttpApp(makeConfig(overrides));
  const srv = createServer(h.app);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    handle: h,
    server: srv,
    port,
    stop: async () => {
      await h.dispose();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

/** HTTP-запрос с полным контролем заголовков (fetch запрещает host/origin). */
function rawRequest(
  port: number,
  options: { path: string; method?: string; headers?: Record<string, string> },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

let healthHits = 0;

beforeAll(async () => {
  // Мок 1С: health отвечает ok, JSON-RPC отвечает пустыми списками,
  // /files/* отдает бинарное содержимое с Content-Disposition
  onecServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/health")) {
        healthHits++;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url?.includes("/files/")) {
        res.setHeader("content-type", "application/octet-stream");
        res.setHeader("content-disposition", 'attachment; filename="task.bin"');
        res.end("DATA");
        return;
      }
      res.setHeader("content-type", "application/json");
      let id: unknown = null;
      try {
        id = (JSON.parse(body) as { id?: unknown }).id ?? null;
      } catch {
        // пустое тело
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { instructions: "test", tools: [], resources: [], prompts: [] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => onecServer.listen(0, "127.0.0.1", resolve));
  onecUrl = `http://127.0.0.1:${(onecServer.address() as AddressInfo).port}`;

  handle = await createHttpApp(makeConfig());
  appServer = createServer(handle.app);
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await handle.dispose();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => onecServer.close(() => resolve()));
});

// --- Хелперы ---

const ACCEPT = "application/json, text/event-stream";

function initializeBody(): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
}

function toolsListBody(): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
}

async function initializeSession(base: string = baseUrl): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT },
    body: initializeBody(),
  });
  expect(res.status).toBe(200);
  const sessionId = res.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  await res.body?.cancel();
  return sessionId as string;
}

/** Извлекает JSON-RPC сообщение из SSE-ответа POST /mcp. */
async function readSseResult(res: Response): Promise<unknown> {
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return line ? JSON.parse(line.slice(6)) : undefined;
}

async function postToSession(sessionId: string, body: string): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: ACCEPT,
      "mcp-session-id": sessionId,
    },
    body,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Тесты ---

describe("/mcp — создание сессии", () => {
  it("initialize без session id создаёт сессию и возвращает Mcp-Session-Id", async () => {
    const sessionId = await initializeSession();
    expect(sessionId.length).toBeGreaterThan(0);
  });

  it("initialize с устаревшим session id создаёт новую сессию (прозрачное восстановление)", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        "mcp-session-id": "00000000-0000-0000-0000-000000000000",
      },
      body: initializeBody(),
    });
    expect(res.status).toBe(200);
    const newId = res.headers.get("mcp-session-id");
    expect(newId).toBeTruthy();
    expect(newId).not.toBe("00000000-0000-0000-0000-000000000000");
    await res.body?.cancel();
  });
});

describe("/mcp — неизвестная сессия (спецификация MCP)", () => {
  it("POST с неизвестным session id отвечает 404 и кодом -32001", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        "mcp-session-id": "11111111-1111-1111-1111-111111111111",
      },
      body: toolsListBody(),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { code?: number } };
    expect(body.error?.code).toBe(-32001);
  });

  it("GET с неизвестным session id отвечает 404", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        "mcp-session-id": "22222222-2222-2222-2222-222222222222",
      },
    });
    expect(res.status).toBe(404);
    await res.body?.cancel();
  });

  it("DELETE с неизвестным session id отвечает 404", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": "33333333-3333-3333-3333-333333333333" },
    });
    expect(res.status).toBe(404);
  });

  it("POST без session id и не-initialize отвечает 400", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT },
      body: toolsListBody(),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: number } };
    expect(body.error?.code).toBe(-32000);
  });
});

describe("лимиты тела запроса", () => {
  it("большое тело на не-/mcp эндпоинт отвергается с 413", async () => {
    const res = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(200_000) }),
    });
    expect(res.status).toBe(413);
  });

  it("/mcp принимает большое тело (лимит 50mb)", async () => {
    const body = JSON.parse(initializeBody()) as {
      params: { clientInfo: Record<string, unknown> };
    };
    body.params.clientInfo.pad = "a".repeat(200_000);
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: ACCEPT },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });
});

describe("кап количества сессий", () => {
  it("при превышении лимита вытесняется самая старая сессия", async () => {
    const h2 = await createHttpApp(makeConfig({ maxSessions: 2, sessionTtlMs: 60_000 }));
    const srv2 = createServer(h2.app);
    await new Promise<void>((resolve) => srv2.listen(0, "127.0.0.1", resolve));
    const base2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;

    try {
      const s1 = await initializeSession(base2);
      const s2 = await initializeSession(base2);
      const s3 = await initializeSession(base2);

      const check = async (sid: string) =>
        fetch(`${base2}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: ACCEPT,
            "mcp-session-id": sid,
          },
          body: toolsListBody(),
        });

      const r1 = await check(s1);
      expect(r1.status).toBe(404); // самая старая вытеснена

      const r2 = await check(s2);
      expect(r2.status).toBe(200);
      await r2.body?.cancel();

      const r3 = await check(s3);
      expect(r3.status).toBe(200);
      await r3.body?.cancel();
    } finally {
      await h2.dispose();
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
    }
  });
});

describe("кэширование health-check при создании сессии", () => {
  it("повторные initialize не порождают шторм health-check'ов в 1С", async () => {
    const before = healthHits;
    await initializeSession();
    await initializeSession();
    // Кэш валидатора (10 сек) — максимум один реальный health-check
    expect(healthHits - before).toBeLessThanOrEqual(1);
  });
});

describe("save_file — ограничение каталога записи", () => {
  async function callSaveFile(sessionId: string, args: Record<string, unknown>) {
    const res = await postToSession(
      sessionId,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "save_file", arguments: args },
      }),
    );
    expect(res.status).toBe(200);
    return (await readSseResult(res)) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
  }

  it("в HTTP-режиме запись по произвольному пути отклоняется", async () => {
    const sessionId = await initializeSession();
    const outside = process.platform === "win32" ? "C:\\evil-dir\\evil.bin" : "/etc/evil.bin";
    setLogLevel("WARNING");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const msg = await callSaveFile(sessionId, { file_id: "ref_files_a", path: outside });
      expect(msg.result?.isError).toBe(true);
      expect(msg.result?.content?.[0]?.text).toMatch(/outside/i);
      // Попытка записи за пределы каталога — в журнал аномалий, без стека в ответе
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("WARNING") && l.includes("путь вне разрешённого"))).toBe(
        true,
      );
      expect(msg.result?.content?.[0]?.text).not.toMatch(/\bat .*\.(js|ts):\d+/);
    } finally {
      spy.mockRestore();
      setLogLevel("ERROR");
    }
  });

  it("save_file с path: null — как без path (клиенты так передают необязательный аргумент)", async () => {
    const sessionId = await initializeSession();
    const msg = await callSaveFile(sessionId, { file_id: "ref_files_c", path: null });
    expect(msg.result?.isError).toBe(false);
  });

  it("save_file с нестроковыми аргументами — понятная ошибка, а не исключение", async () => {
    const sessionId = await initializeSession();
    const msg = await callSaveFile(sessionId, { file_id: 42 });
    expect(msg.result?.isError).toBe(true);
    expect(msg.result?.content?.[0]?.text).toContain("file_id");
  });

  it("в HTTP-режиме файл без path сохраняется в служебный каталог", async () => {
    const sessionId = await initializeSession();
    const msg = await callSaveFile(sessionId, { file_id: "ref_files_b" });
    expect(msg.result?.isError).toBe(false);
    const payload = JSON.parse(msg.result?.content?.[0]?.text ?? "{}") as { path?: string };
    expect(payload.path).toContain("mcp-files");
  });
});

describe("CORS", () => {
  it("отдаёт Access-Control-Allow-Origin только разрешённому origin", async () => {
    const app2 = await startApp({ corsOrigins: ["https://good.example"] });
    try {
      const good = await rawRequest(app2.port, {
        path: "/info",
        headers: { origin: "https://good.example" },
      });
      expect(good.headers["access-control-allow-origin"]).toBe("https://good.example");
      expect(good.headers["access-control-allow-credentials"]).toBe("true");

      const evil = await rawRequest(app2.port, {
        path: "/info",
        headers: { origin: "https://evil.example" },
      });
      expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
      expect(evil.headers["access-control-allow-credentials"]).toBeUndefined();
    } finally {
      await app2.stop();
    }
  });

  it("wildcard отдаёт * без credentials", async () => {
    const res = await rawRequest((appServer.address() as AddressInfo).port, {
      path: "/info",
      headers: { origin: "https://anything.example" },
    });
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("защита от DNS rebinding (MCP_ALLOWED_HOSTS)", () => {
  it("запрос с чужим Host отклоняется 403, разрешённый проходит", async () => {
    const app2 = await startApp({ allowedHosts: ["localhost"] });
    try {
      const ok = await rawRequest(app2.port, {
        path: "/info",
        headers: { host: "localhost:8000" },
      });
      expect(ok.status).toBe(200);

      const rebind = await rawRequest(app2.port, {
        path: "/info",
        headers: { host: "attacker.example" },
      });
      expect(rebind.status).toBe(403);
    } finally {
      await app2.stop();
    }
  });

  it("без настройки проверка Host отключена", async () => {
    const res = await rawRequest((appServer.address() as AddressInfo).port, {
      path: "/info",
      headers: { host: "anything.example" },
    });
    expect(res.status).toBe(200);
  });
});

describe("request-логирование", () => {
  it("ответы с ошибкой логируются на WARNING", async () => {
    setLogLevel("WARNING"); // setup.ts глушит тестовый прогон уровнем ERROR
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: ACCEPT,
          "mcp-session-id": "99999999-9999-9999-9999-999999999999",
        },
        body: toolsListBody(),
      });
      expect(res.status).toBe(404);
      await sleep(100); // лог пишется по закрытию ответа
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("WARNING") && l.includes("POST /mcp 404"))).toBe(true);
    } finally {
      spy.mockRestore();
      setLogLevel("ERROR");
    }
  });

  it("успешные запросы логируются на DEBUG", async () => {
    setLogLevel("DEBUG");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = await fetch(`${baseUrl}/info`);
      expect(res.status).toBe(200);
      await sleep(100);
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("DEBUG") && l.includes("GET /info 200"))).toBe(true);
    } finally {
      spy.mockRestore();
      setLogLevel("ERROR");
    }
  });
});

describe("/mcp — TTL сессий", () => {
  it("сессия без активности вычищается по TTL, следующий запрос получает 404", async () => {
    const sessionId = await initializeSession();
    await sleep(SESSION_TTL_MS * 3 + 100);
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        "mcp-session-id": sessionId,
      },
      body: toolsListBody(),
    });
    expect(res.status).toBe(404);
  });

  it("сессия с открытым SSE-стримом переживает TTL", async () => {
    const sessionId = await initializeSession();

    // Открываем standalone SSE-стрим и держим его открытым
    const abort = new AbortController();
    const ssePromise = fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { accept: "text/event-stream", "mcp-session-id": sessionId },
      signal: abort.signal,
    });
    const sseRes = await ssePromise;
    expect(sseRes.status).toBe(200);

    // Ждём заметно дольше TTL: с открытым стримом сессия должна жить
    await sleep(SESSION_TTL_MS * 3 + 100);

    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        "mcp-session-id": sessionId,
      },
      body: toolsListBody(),
    });
    expect(res.status).toBe(200);
    await res.body?.cancel();

    abort.abort();

    // После закрытия стрима сессия истекает по TTL как обычно
    await sleep(SESSION_TTL_MS * 3 + 100);
    const res2 = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        "mcp-session-id": sessionId,
      },
      body: toolsListBody(),
    });
    expect(res2.status).toBe(404);
  });
});

describe("недоступность 1С: подробный текст ошибки", () => {
  const IIS_500 = `<html><head><title>IIS 10.0 — 500.0 — Internal Server Error</title></head><body>
<h2>Подробные сведения об ошибке:</h2><table>
<tr><th>Модуль</th><td>&nbsp;&nbsp;&nbsp;<code>IsapiModule</code></td></tr>
<tr><th>Уведомление</th><td>&nbsp;&nbsp;&nbsp;<code>ExecuteRequestHandler</code></td></tr>
<tr><th>Обработчик</th><td>&nbsp;&nbsp;&nbsp;<code>1C Web-service Extension</code></td></tr>
<tr><th>Код ошибки</th><td>&nbsp;&nbsp;&nbsp;<code>0x80004005</code></td></tr>
<tr><th>Физический путь</th><td>&nbsp;&nbsp;&nbsp;C:/inetpub/wwwroot/tracker/hs/mcp/health</td></tr>
<tr><th>Метод входа</th><td>&nbsp;&nbsp;&nbsp;Анонимная</td></tr>
</table></body></html>`;
  const SUMMARY = "HTTP 500: IsapiModule / 1C Web-service Extension / 0x80004005";

  let failingStatus = 500;
  let failingServer: Server;
  let failingUrl: string;

  beforeAll(async () => {
    failingServer = createServer((req, res) => {
      req.resume();
      res.statusCode = failingStatus;
      res.setHeader("content-type", failingStatus === 500 ? "text/html" : "text/plain");
      res.end(failingStatus === 500 ? IIS_500 : "");
    });
    await new Promise<void>((resolve) => failingServer.listen(0, "127.0.0.1", resolve));
    failingUrl = `http://127.0.0.1:${(failingServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => failingServer.close(() => resolve()));
  });

  it("initialize: 503 с модулем, обработчиком и кодом ошибки IIS, без путей", async () => {
    failingStatus = 500;
    const app = await startApp({ onecUrl: failingUrl });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT },
        body: initializeBody(),
      });
      expect(res.status).toBe(503);
      const text = await res.text();
      const body = JSON.parse(text) as { error: { code: number; message: string } };
      expect(body.error.message).toContain(
        `1C service unavailable: ${SUMMARY}. Вероятно, информационную базу 1С необходимо опубликовать на веб-сервере`,
      );
      expect(text).not.toMatch(/inetpub|127\.0\.0\.1/);
    } finally {
      await app.stop();
    }
  });

  it("initialize: ответ 401 от 1С остаётся ошибкой авторизации, а не недоступностью", async () => {
    failingStatus = 401;
    const app = await startApp({ onecUrl: failingUrl });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT },
        body: initializeBody(),
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("invalid_token");
    } finally {
      await app.stop();
    }
  });

  it("initialize: текст «HTTP 401» в теле ответа 502 не превращает сбой в ошибку авторизации", async () => {
    const proxyServer = createServer((req, res) => {
      req.resume();
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end("backend answered HTTP 401");
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
    const app = await startApp({ onecUrl: url });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT },
        body: initializeBody(),
      });
      expect(res.status).toBe(503);
    } finally {
      await app.stop();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  it("страница входа OAuth2: сводка ошибки 1С видна, пути и адреса — нет", async () => {
    failingStatus = 500;
    const app = await startApp({
      onecUrl: failingUrl,
      authMode: "oauth2",
      onecUsername: "",
      onecPassword: "",
    });
    try {
      const qs = new URLSearchParams({
        redirect_uri: "http://localhost/cb",
        code_challenge: "x".repeat(43),
      });
      const res = await fetch(`http://127.0.0.1:${app.port}/authorize?${qs.toString()}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: "u", password: "p" }),
      });
      expect(res.status).toBe(503);
      const html = await res.text();
      expect(html).toContain("IsapiModule / 1C Web-service Extension / 0x80004005");
      expect(html).toContain("необходимо опубликовать на веб-сервере");
      expect(html).not.toMatch(/inetpub|127\.0\.0\.1/);
    } finally {
      await app.stop();
    }
  });

  it("initialize: отказ в соединении даёт код ошибки и подсказку про MCP_ONEC_URL", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const app = await startApp({ onecUrl: url });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT },
        body: initializeBody(),
      });
      expect(res.status).toBe(503);
      const text = await res.text();
      const body = JSON.parse(text) as { error: { message: string } };
      expect(body.error.message).toContain("ECONNREFUSED");
      expect(body.error.message).toContain("MCP_ONEC_URL");
      expect(text).not.toContain("127.0.0.1");
    } finally {
      await app.stop();
    }
  });

  it("tools/call при сбое 1С возвращает сводку и подсказку без стека", async () => {
    const half = createServer((req, res) => {
      req.resume();
      if (req.url?.endsWith("/health")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.statusCode = 500;
      res.setHeader("content-type", "text/html");
      res.end(IIS_500);
    });
    await new Promise<void>((resolve) => half.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(half.address() as AddressInfo).port}`;
    const app = await startApp({ onecUrl: url });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const init = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT },
        body: initializeBody(),
      });
      const sessionId = init.headers.get("mcp-session-id") as string;
      await init.body?.cancel();

      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: ACCEPT,
          "mcp-session-id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_task", arguments: {} },
        }),
      });
      const msg = (await readSseResult(res)) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      const text = msg.result.content[0]?.text ?? "";
      expect(msg.result.isError).toBe(true);
      expect(text).toContain(SUMMARY);
      expect(text).toContain("необходимо опубликовать на веб-сервере");
      expect(text).not.toMatch(/\n\s+at /);
    } finally {
      await app.stop();
      await new Promise<void>((resolve) => half.close(() => resolve()));
    }
  });
});

// =============================================
// Изоляция пользователей: MCP-сессия принадлежит владельцу токена
// =============================================

describe("изоляция пользователей OAuth2 на /mcp", () => {
  interface OneCCall {
    path: string;
    auth: string | undefined;
    method: string | undefined;
  }

  let isoOnec: Server;
  let isoOnecUrl: string;
  const calls: OneCCall[] = [];

  const basic = (login: string, password: string) =>
    "Basic " + Buffer.from(`${login}:${password}`).toString("base64");

  beforeAll(async () => {
    // Мок 1С принимает любые учётки и запоминает, с какой пришёл каждый запрос
    isoOnec = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        calls.push({ path: req.url ?? "", auth: req.headers.authorization, method: req.method });
        res.setHeader("content-type", "application/json");
        if (req.url?.endsWith("/health")) {
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        let parsed: { id?: unknown; method?: string } = {};
        try {
          parsed = JSON.parse(body) as { id?: unknown; method?: string };
        } catch {
          // пустое тело
        }
        const result =
          parsed.method === "tools/call"
            ? { content: [{ type: "text", text: "ok" }], isError: false }
            : { instructions: "test", tools: [], resources: [], prompts: [] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result }));
      });
    });
    await new Promise<void>((resolve) => isoOnec.listen(0, "127.0.0.1", resolve));
    isoOnecUrl = `http://127.0.0.1:${(isoOnec.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => isoOnec.close(() => resolve()));
  });

  async function startOAuthApp(overrides: Partial<Config> = {}) {
    return startApp({
      onecUrl: isoOnecUrl,
      onecUsername: undefined,
      onecPassword: "",
      authMode: "oauth2",
      sessionTtlMs: 60_000,
      authRateLimitMaxAttempts: 0,
      ...overrides,
    });
  }

  async function passwordGrant(
    base: string,
    username: string,
    password: string,
  ): Promise<{ access: string; refresh: string }> {
    const res = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "password", username, password }).toString(),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { access_token: string; refresh_token: string };
    return { access: json.access_token, refresh: json.refresh_token };
  }

  async function initAs(base: string, token: string, sessionId?: string): Promise<string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: ACCEPT,
      authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const res = await fetch(`${base}/mcp`, { method: "POST", headers, body: initializeBody() });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    await res.body?.cancel();
    return sid as string;
  }

  function toolCallBody(id = 7): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    });
  }

  async function send(
    base: string,
    opts: { token?: string; sessionId?: string; body?: string; method?: string; path?: string },
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: ACCEPT };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.sessionId) headers["mcp-session-id"] = opts.sessionId;
    return fetch(`${base}${opts.path ?? "/mcp"}`, {
      method: opts.method ?? "POST",
      headers,
      body: opts.body,
    });
  }

  function rpcCallsSince(mark: number): OneCCall[] {
    return calls.slice(mark).filter((c) => c.path.endsWith("/rpc"));
  }

  it("запрос с токеном B в сессию A отклоняется 404 и не уходит в 1С под A", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const bob = await passwordGrant(base, "bob", "pb");
      const sidA = await initAs(base, alice.access);

      const mark = calls.length;
      const res = await send(base, { token: bob.access, sessionId: sidA, body: toolCallBody() });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error?: { code?: number } };
      expect(body.error?.code).toBe(-32001);
      expect(rpcCallsSince(mark)).toHaveLength(0);

      // Владелец продолжает работать в своей сессии, в 1С — под своей учёткой
      const own = await send(base, { token: alice.access, sessionId: sidA, body: toolCallBody() });
      expect(own.status).toBe(200);
      await readSseResult(own);
      const rpc = rpcCallsSince(mark);
      expect(rpc.length).toBeGreaterThan(0);
      expect(rpc.every((c) => c.auth === basic("alice", "pa"))).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it("уведомление с токеном B в сессию A отклоняется 404", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const bob = await passwordGrant(base, "bob", "pb");
      const sidA = await initAs(base, alice.access);
      const res = await send(base, {
        token: bob.access,
        sessionId: sidA,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7 },
        }),
      });
      expect(res.status).toBe(404);
      await res.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("GET и DELETE с токеном B в сессию A отклоняются 404, сессия A остаётся жива", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const bob = await passwordGrant(base, "bob", "pb");
      const sidA = await initAs(base, alice.access);

      const get = await send(base, { token: bob.access, sessionId: sidA, method: "GET" });
      expect(get.status).toBe(404);
      await get.body?.cancel();

      const del = await send(base, { token: bob.access, sessionId: sidA, method: "DELETE" });
      expect(del.status).toBe(404);
      await del.body?.cancel();

      const own = await send(base, { token: alice.access, sessionId: sidA, body: toolsListBody() });
      expect(own.status).toBe(200);
      await own.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("DELETE владельцем закрывает его сессию", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const sidA = await initAs(base, alice.access);
      const del = await send(base, { token: alice.access, sessionId: sidA, method: "DELETE" });
      expect(del.status).toBe(200);
      const after = await send(base, {
        token: alice.access,
        sessionId: sidA,
        body: toolsListBody(),
      });
      expect(after.status).toBe(404);
      await after.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("initialize с токеном B и id сессии A создаёт новую сессию B, сессия A жива", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const bob = await passwordGrant(base, "bob", "pb");
      const sidA = await initAs(base, alice.access);

      const mark = calls.length;
      const sidB = await initAs(base, bob.access, sidA);
      expect(sidB).not.toBe(sidA);
      expect(rpcCallsSince(mark).every((c) => c.auth === basic("bob", "pb"))).toBe(true);

      const ownA = await send(base, {
        token: alice.access,
        sessionId: sidA,
        body: toolsListBody(),
      });
      expect(ownA.status).toBe(200);
      await ownA.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("после ротации refresh-токена владелец продолжает в той же сессии", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const sidA = await initAs(base, alice.access);
      const refreshed = await fetch(`${base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: alice.refresh,
        }).toString(),
      });
      expect(refreshed.status).toBe(200);
      const { access_token } = (await refreshed.json()) as { access_token: string };
      expect(access_token).not.toBe(alice.access);

      const res = await send(base, { token: access_token, sessionId: sidA, body: toolsListBody() });
      expect(res.status).toBe(200);
      await res.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("тот же логин с другим паролем не попадает в сессию со старым паролем", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const oldPass = await passwordGrant(base, "alice", "old");
      const newPass = await passwordGrant(base, "alice", "new");
      const sid = await initAs(base, oldPass.access);
      const res = await send(base, {
        token: newPass.access,
        sessionId: sid,
        body: toolsListBody(),
      });
      expect(res.status).toBe(404);
      await res.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("чужие запросы не продлевают TTL сессии", async () => {
    const app = await startOAuthApp({ sessionTtlMs: 300 });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const bob = await passwordGrant(base, "bob", "pb");
      const sidA = await initAs(base, alice.access);
      // Боб «стучится» в сессию дольше её TTL
      for (let i = 0; i < 10; i++) {
        const r = await send(base, { token: bob.access, sessionId: sidA, body: toolsListBody() });
        expect(r.status).toBe(404);
        await r.body?.cancel();
        await sleep(100);
      }
      const own = await send(base, { token: alice.access, sessionId: sidA, body: toolsListBody() });
      expect(own.status).toBe(404); // сессия истекла: Боб её не удержал
      await own.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("проверка токена распознаёт /mcp в любом регистре и кодировке (без опоры на маршрутизатор)", () => {
    for (const path of [
      "/mcp",
      "/MCP",
      "/Mcp",
      "/mcp/",
      "/%6Dcp",
      "/%4DCP",
      "/MCP/x",
      "/mcp/.well-known/x",
    ]) {
      expect(isMcpPath(path), path).toBe(true);
    }
    for (const path of ["/", "/token", "/authorize", "/health", "/m%63"]) {
      expect(isMcpPath(path), path).toBe(false);
    }
  });

  it("путь /mcp в другом регистре или с кодированием не обходит проверку токена", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const sidA = await initAs(base, alice.access);
      const mark = calls.length;
      for (const path of ["/MCP", "/Mcp", "/mcp/", "/%6Dcp", "/%4DCP"]) {
        for (const method of ["POST", "GET", "DELETE"]) {
          const res = await send(base, {
            sessionId: sidA,
            method,
            path,
            body: method === "POST" ? toolCallBody() : undefined,
          });
          expect([401, 404], `${method} ${path}`).toContain(res.status);
          await res.body?.cancel();
        }
      }
      expect(rpcCallsSince(mark)).toHaveLength(0);
      // Сессия A не закрыта чужим DELETE по обходному пути
      const own = await send(base, { token: alice.access, sessionId: sidA, body: toolsListBody() });
      expect(own.status).toBe(200);
      await own.body?.cancel();
    } finally {
      await app.stop();
    }
  });

  it("маршруты различают регистр: /MCP с валидным токеном не обслуживается как /mcp", async () => {
    const app = await startOAuthApp();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "pa");
      const mark = calls.length;
      for (const path of ["/MCP", "/Mcp"]) {
        const res = await send(base, { token: alice.access, path, body: initializeBody() });
        expect(res.status, path).toBe(404);
        await res.body?.cancel();
      }
      expect(calls.length).toBe(mark);
    } finally {
      await app.stop();
    }
  });

  it("попытка войти в чужую сессию пишется в WARNING с обоими логинами, без секретов", async () => {
    const app = await startOAuthApp();
    setLogLevel("WARNING");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const alice = await passwordGrant(base, "alice", "secret-a");
      const bob = await passwordGrant(base, "bob", "secret-b");
      const sidA = await initAs(base, alice.access);
      const res = await send(base, { token: bob.access, sessionId: sidA, body: toolCallBody() });
      expect(res.status).toBe(404);
      await res.body?.cancel();
      await initAs(base, bob.access, sidA);
      await sleep(50);

      const lines = spy.mock.calls.map((c) => String(c[0]));
      const foreign = lines.filter((l) => l.includes("WARNING") && l.includes("чуж"));
      expect(foreign.length).toBeGreaterThanOrEqual(2);
      for (const l of foreign) {
        expect(l).toContain("alice");
        expect(l).toContain("bob");
      }
      const all = lines.join("\n");
      for (const secret of ["secret-a", "secret-b", alice.access, bob.access, sidA]) {
        expect(all).not.toContain(secret);
      }
    } finally {
      spy.mockRestore();
      setLogLevel("ERROR");
      await app.stop();
    }
  });
});

// =============================================
// Сеансы 1С в HTTP-режиме: публикация с reuseSessions=use
// =============================================

describe("HTTP-режим с публикацией 1С в reuseSessions=use", () => {
  let useMock: OneCMock;

  beforeAll(async () => {
    useMock = await startOneCMock("use");
  });

  afterAll(async () => {
    await useMock.close();
  });

  async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("условие не выполнилось вовремя");
      await sleep(20);
    }
  }

  it("вход по паролю проверяет учётку в сеансе 1С и закрывает его", async () => {
    const app = await startApp({
      onecUrl: useMock.url,
      authMode: "oauth2",
      onecUsername: undefined,
      authRateLimitMaxAttempts: 0,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${app.port}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          username: "carol",
          password: "pc",
        }).toString(),
      });
      expect(res.status).toBe(200);
      await res.body?.cancel();
      await waitFor(() => useMock.sessions.size === 0);
      expect(useMock.requests.some((r) => r.ibsession === "finish")).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it("MCP-сессия работает в сеансе 1С, а остановка прокси завершает сеансы 1С", async () => {
    const app = await startApp({ onecUrl: useMock.url, sessionTtlMs: 60_000 });
    let stopped = false;
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const sid = await initializeSession(base);
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: ACCEPT, "mcp-session-id": sid },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        }),
      });
      const msg = (await readSseResult(res)) as { result: { content: Array<{ text: string }> } };
      expect(msg.result.content[0]?.text).toBe("served-as:admin");
      expect(useMock.sessions.size).toBeGreaterThan(0);

      await app.stop();
      stopped = true;
      expect(useMock.sessions.size).toBe(0);
    } finally {
      if (!stopped) await app.stop();
    }
  });

  it("неудавшийся initialize (неверный Accept) не оставляет висящих сеансов 1С", async () => {
    // OAuth2 без статической учётки: instructions не закешированы при старте,
    // и initialize идёт в 1С под учёткой пользователя — открывает сеанс
    const app = await startApp({
      onecUrl: useMock.url,
      authMode: "oauth2",
      onecUsername: undefined,
      authRateLimitMaxAttempts: 0,
      sessionTtlMs: 60_000,
    });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const tokenRes = await fetch(`${base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          username: "dave",
          password: "pd",
        }).toString(),
      });
      const { access_token } = (await tokenRes.json()) as { access_token: string };
      await waitFor(() => useMock.sessions.size === 0);
      const before = useMock.rpcExecutions;
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/plain",
          authorization: `Bearer ${access_token}`,
        },
        body: initializeBody(),
      });
      expect(useMock.rpcExecutions).toBeGreaterThan(before); // сеанс 1С действительно открывался
      expect(res.status).toBe(406);
      await res.body?.cancel();
      await waitFor(() => useMock.sessions.size === 0);
    } finally {
      await app.stop();
    }
  });
});

// =============================================
// Аудит безопасности: OAuth2-ручки, заголовки, перебор паролей, журнал
// =============================================

describe("безопасность OAuth2 и HTTP", () => {
  let authOnec: Server;
  let authOnecUrl: string;
  /** Сколько проверок учётки дошло до 1С. */
  let onecChecks = 0;
  /** Задержка ответа 1С — для параллельного перебора. */
  let onecDelayMs = 0;

  beforeAll(async () => {
    // Мок 1С: пароль "right" подходит любому логину, остальное — 401
    authOnec = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        onecChecks++;
        const auth = req.headers.authorization ?? "";
        const [, password] = Buffer.from(auth.replace(/^Basic /, ""), "base64")
          .toString("utf8")
          .split(":");
        setTimeout(() => {
          if (password !== "right") {
            res.statusCode = 401;
            res.end();
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
        }, onecDelayMs);
      });
    });
    await new Promise<void>((resolve) => authOnec.listen(0, "127.0.0.1", resolve));
    authOnecUrl = `http://127.0.0.1:${(authOnec.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => authOnec.close(() => resolve()));
  });

  function startAuthApp(overrides: Partial<Config> = {}) {
    return startApp({
      onecUrl: authOnecUrl,
      onecUsername: undefined,
      onecPassword: "",
      authMode: "oauth2",
      authRateLimitMaxAttempts: 0,
      ...overrides,
    });
  }

  function authorizeQuery(redirectUri: string): string {
    return new URLSearchParams({
      response_type: "code",
      client_id: "mcp-public-client",
      redirect_uri: redirectUri,
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      state: "st",
    }).toString();
  }

  async function postAuthorize(
    port: number,
    redirectUri: string,
    username = "u",
    password = "right",
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/authorize?${authorizeQuery(redirectUri)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password }),
      redirect: "manual",
    });
  }

  function captureLog(level: string): { lines: () => string[]; restore: () => void } {
    setLogLevel(level);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return {
      lines: () => spy.mock.calls.map((c) => String(c[0])),
      restore: () => {
        spy.mockRestore();
        setLogLevel("ERROR");
      },
    };
  }

  describe("redirect_uri на /authorize", () => {
    it("чужой https-домен отклоняется до проверки пароля: код не выдаётся", async () => {
      const app = await startAuthApp();
      try {
        const evil = "https://evil.example/cb";
        const page = await fetch(`http://127.0.0.1:${app.port}/authorize?${authorizeQuery(evil)}`);
        expect(page.status).toBe(400);
        expect(await page.text()).toContain("evil.example");

        onecChecks = 0;
        const res = await postAuthorize(app.port, evil);
        expect(res.status).toBe(400);
        expect(res.headers.get("location")).toBeNull();
        expect(onecChecks).toBe(0);
      } finally {
        await app.stop();
      }
    });

    it("обманные адреса отклоняются: суффикс домена, http, userinfo, javascript:", async () => {
      const app = await startAuthApp();
      try {
        for (const uri of [
          "https://claude.ai.evil.example/cb",
          "http://claude.ai/api/mcp/auth_callback",
          "https://claude.ai@evil.example/cb",
          "javascript:alert(1)",
          "not a url",
        ]) {
          const res = await fetch(`http://127.0.0.1:${app.port}/authorize?${authorizeQuery(uri)}`);
          expect(res.status, uri).toBe(400);
        }
      } finally {
        await app.stop();
      }
    });

    it("loopback с любым портом и известные клиенты разрешены", async () => {
      const app = await startAuthApp();
      try {
        for (const uri of [
          "http://127.0.0.1:11855/callback/qbsr-MODI-Eb",
          "http://localhost:45373/callback",
          "http://[::1]:8080/cb",
          "https://claude.ai/api/mcp/auth_callback",
          "https://chatgpt.com/connector_platform_oauth_redirect",
          "cursor://anysphere.cursor-mcp/oauth/callback",
        ]) {
          const res = await fetch(`http://127.0.0.1:${app.port}/authorize?${authorizeQuery(uri)}`);
          expect(res.status, uri).toBe(200);
        }
      } finally {
        await app.stop();
      }
    });

    it("код дописывается к redirect_uri с собственными параметрами корректно", async () => {
      const app = await startAuthApp();
      try {
        const res = await postAuthorize(app.port, "http://127.0.0.1:5555/cb?x=1");
        expect(res.status).toBe(302);
        const location = new URL(res.headers.get("location") ?? "");
        expect(location.origin + location.pathname).toBe("http://127.0.0.1:5555/cb");
        expect(location.searchParams.get("x")).toBe("1");
        expect(location.searchParams.get("code")).toBeTruthy();
        expect(location.searchParams.get("state")).toBe("st");
      } finally {
        await app.stop();
      }
    });

    it("список расширяется настройкой; публичный домен прокси разрешён; * снимает проверку", async () => {
      const app = await startAuthApp({
        oauth2AllowedRedirects: ["client.example.org", "*.corp.example"],
        publicUrl: "https://mcp.example.net",
      });
      try {
        for (const uri of [
          "https://client.example.org/cb",
          "https://a.corp.example/cb",
          "https://mcp.example.net/callback",
        ]) {
          const res = await fetch(`http://127.0.0.1:${app.port}/authorize?${authorizeQuery(uri)}`);
          expect(res.status, uri).toBe(200);
        }
        const res = await fetch(
          `http://127.0.0.1:${app.port}/authorize?${authorizeQuery("https://corp.example.evil/cb")}`,
        );
        expect(res.status).toBe(400);
      } finally {
        await app.stop();
      }

      const open = await startAuthApp({ oauth2AllowedRedirects: ["*"] });
      try {
        const res = await fetch(
          `http://127.0.0.1:${open.port}/authorize?${authorizeQuery("https://anything.example/cb")}`,
        );
        expect(res.status).toBe(200);
      } finally {
        await open.stop();
      }
    });

    it("отклонённый redirect_uri пишется в WARNING с хостом и IP", async () => {
      const app = await startAuthApp();
      const log = captureLog("WARNING");
      try {
        await fetch(
          `http://127.0.0.1:${app.port}/authorize?${authorizeQuery("https://evil.example/cb")}`,
        );
        const line = log.lines().find((l) => l.includes("redirect_uri отклонён"));
        expect(line).toBeDefined();
        expect(line).toContain("evil.example");
        expect(line).toContain("ip=");
      } finally {
        log.restore();
        await app.stop();
      }
    });
  });

  describe("порядок проверок и некорректные запросы", () => {
    it("/mcp без токена отвечает 401 до разбора тела", async () => {
      const app = await startAuthApp();
      try {
        const res = await fetch(`http://127.0.0.1:${app.port}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: ACCEPT },
          body: "{not json",
        });
        expect(res.status).toBe(401);
      } finally {
        await app.stop();
      }
    });

    it("POST /token и /authorize без тела — 400, а не 500", async () => {
      const app = await startAuthApp();
      try {
        const token = await fetch(`http://127.0.0.1:${app.port}/token`, { method: "POST" });
        expect(token.status).toBe(400);
        const authorize = await fetch(
          `http://127.0.0.1:${app.port}/authorize?${authorizeQuery("http://127.0.0.1:1/cb")}`,
          { method: "POST" },
        );
        expect(authorize.status).toBe(400);
      } finally {
        await app.stop();
      }
    });

    it("метаданные защищённого ресурса доступны и по пути с /mcp (RFC 9728)", async () => {
      const app = await startAuthApp();
      try {
        const res = await fetch(
          `http://127.0.0.1:${app.port}/.well-known/oauth-protected-resource/mcp`,
        );
        expect(res.status).toBe(200);
        const json = (await res.json()) as { authorization_servers?: unknown };
        expect(json.authorization_servers).toBeDefined();
      } finally {
        await app.stop();
      }
    });
  });

  describe("заголовки безопасности", () => {
    it("нет X-Powered-By, есть nosniff; /token — no-store; страница входа не встраивается в iframe", async () => {
      const app = await startAuthApp();
      try {
        const info = await fetch(`http://127.0.0.1:${app.port}/info`);
        expect(info.headers.get("x-powered-by")).toBeNull();
        expect(info.headers.get("x-content-type-options")).toBe("nosniff");

        const token = await fetch(`http://127.0.0.1:${app.port}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "password", username: "u", password: "right" }),
        });
        expect(token.status).toBe(200);
        expect(token.headers.get("cache-control")).toContain("no-store");
        expect(token.headers.get("pragma")).toBe("no-cache");

        const page = await fetch(
          `http://127.0.0.1:${app.port}/authorize?${authorizeQuery("http://127.0.0.1:1/cb")}`,
        );
        expect(page.status).toBe(200);
        expect(page.headers.get("x-frame-options")).toBe("DENY");
        expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(page.headers.get("referrer-policy")).toBe("no-referrer");
        expect(page.headers.get("cache-control")).toContain("no-store");
      } finally {
        await app.stop();
      }
    });
  });

  describe("перебор паролей", () => {
    it("логин в счётчике попыток не зависит от регистра (1С регистр не различает)", async () => {
      const app = await startAuthApp({ authRateLimitMaxAttempts: 3, authRateLimitByIp: false });
      try {
        for (const login of ["Bob", "BOB", "bob "]) {
          const res = await postAuthorize(app.port, "http://127.0.0.1:1/cb", login, "wrong");
          expect(res.status).toBe(401);
        }
        const blocked = await postAuthorize(app.port, "http://127.0.0.1:1/cb", "bOb", "wrong");
        expect(blocked.status).toBe(429);
      } finally {
        await app.stop();
      }
    });

    it("одновременные входы разных сотрудников с одного IP (NAT) не упираются в резерв", async () => {
      const app = await startAuthApp({ authRateLimitMaxAttempts: 2, authRateLimitByIp: true });
      onecDelayMs = 100;
      try {
        const results = await Promise.all(
          ["anna", "boris", "vera", "gleb", "dina"].map((username) =>
            fetch(`http://127.0.0.1:${app.port}/token`, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ grant_type: "password", username, password: "right" }),
            }),
          ),
        );
        expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      } finally {
        onecDelayMs = 0;
        await app.stop();
      }
    });

    it("/register с тысячами мусорных redirect_uris пишет короткую запись", async () => {
      const app = await startAuthApp();
      const log = captureLog("WARNING");
      try {
        const res = await fetch(`http://127.0.0.1:${app.port}/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: Array.from({ length: 20_000 }, () => 1) }),
        });
        expect(res.status).toBe(200);
        const line = log.lines().find((l) => l.includes("вне политики"));
        expect(line).toBeDefined();
        expect(line!.length).toBeLessThan(1500);
        expect(line).toContain("и ещё");
      } finally {
        log.restore();
        await app.stop();
      }
    });

    it("параллельные попытки не обходят лимит: до 1С доходит не больше лимита", async () => {
      const app = await startAuthApp({ authRateLimitMaxAttempts: 3, authRateLimitByIp: false });
      onecDelayMs = 150;
      onecChecks = 0;
      try {
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            fetch(`http://127.0.0.1:${app.port}/token`, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "password",
                username: "victim",
                password: `guess-${i}`,
              }),
            }),
          ),
        );
        expect(onecChecks).toBeLessThanOrEqual(3);
        expect(results.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(7);
      } finally {
        onecDelayMs = 0;
        await app.stop();
      }
    });

    it("неудачный вход и отказ по лимиту пишутся в WARNING с IP; логин без переводов строк", async () => {
      const app = await startAuthApp({ authRateLimitMaxAttempts: 1, authRateLimitByIp: false });
      const log = captureLog("WARNING");
      try {
        const forged = "eve\n2026-01-01T00:00:00.000Z - main - INFO - подделка";
        await postAuthorize(app.port, "http://127.0.0.1:1/cb", forged, "wrong");
        await postAuthorize(app.port, "http://127.0.0.1:1/cb", forged, "wrong");
        const lines = log.lines();
        const failed = lines.find((l) => l.includes("Неудачный вход"));
        expect(failed).toBeDefined();
        expect(failed).toContain("ip=");
        const limited = lines.find((l) => l.includes("Вход отклонён лимитом попыток"));
        expect(limited).toBeDefined();
        expect(limited).toContain("ip=");
        // Каждая запись — ровно одна строка: перевод строки из логина не создаёт новую
        for (const chunk of lines) {
          expect(chunk.trimEnd().split("\n")).toHaveLength(1);
        }
      } finally {
        log.restore();
        await app.stop();
      }
    });
  });
});
