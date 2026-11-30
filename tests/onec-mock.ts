/**
 * Мок HTTP-сервиса MCP 1С с повторным использованием сеансов.
 *
 * Режимы повторяют поведение веб-расширения 1С 8.5, снятое экспериментом и стендом на
 * реальной публикации (T-54293):
 *   - autouse / dontuse — заголовок IBSession и cookie игнорируются;
 *   - use — `IBSession: start` открывает сеанс и выдаёт cookie ibsession,
 *     дальше запрос обязан нести cookie; запрос без заголовка и cookie, как и
 *     cookie неизвестного сеанса, получает 400; cookie завершённого или истёкшего
 *     сеанса — SeanceContextException: 404 на GET, 500 на POST. Cookie сам по себе
 *     авторизует запрос: Authorization при живом cookie не проверяется.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";

/** Тело 400 веб-расширения 1С 8.5: нет заголовка управления сеансами и cookie. */
export const SESSION_HEADER_REQUIRED_400 =
  String.fromCharCode(0xfeff) +
  '<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet type="text/xsl" href="http://localhost:8080/it4/e1csys/vrscore/exception.xslt?sysver=8.5.1.1423"?>' +
  '<exception xmlns="http://v8.1c.ru/8.2/virtual-resource-system" xmlns:xs="http://www.w3.org/2001/XMLSchema" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Exception" ' +
  'clsid="580392e6-ba49-4280-ac67-fcd6f2180121" reason="400">' +
  '<descr xmlns="http://v8.1c.ru/8.1/data/core">Не указан заголовок управления сеансами или куки с идентификатором сеанса.</descr>' +
  '<category xmlns="http://v8.1c.ru/8.1/data/core">00000000000000000000000000</category>' +
  '<creationStack xmlns="http://v8.1c.ru/8.1/data/core">core85.dll:0x0000000000087B68 vrsbase.dll:0x0000000000031EC9 </creationStack>' +
  "</exception>";

/** Тело 404 веб-расширения 1С 8.5: сеанс по cookie завершён или истёк. */
export const SESSION_GONE_404 =
  String.fromCharCode(0xfeff) +
  JSON.stringify({
    "#exception": "{http://v8.1c.ru/8.2/virtual-resource-system}Exception",
    exception: {
      clsid: "580392e6-ba49-4280-ac67-fcd6f2180121",
      reason: 404,
      descr: "HTTP: Not found\nОшибка при выполнении запроса GET к ресурсу /hs/mcp/health:",
      "#inner":
        "{http://v8.1c.ru/8.2/managed-application/seancecontextexception}SeanceContextException",
      inner: {
        clsid: "60c686dc-798f-4d17-aadb-a90156a16eb8",
        reason: 1,
        descr:
          "Сеанс отсутствует или удален\nID=fcf7eb7b-351b-480b-a087-7bc4e5d8607d, File=src\\backend\\src\\SeanceContextImpl.cpp(997)",
        category: "00000000000000010000000000",
      },
      category: "00000000000000000000000000",
      creationStack: "",
    },
  });

/**
 * Тело 500 веб-расширения 1С 8.5 на POST с cookie завершённого или истёкшего
 * сеанса: тот же вложенный SeanceContextException, что у 404 на GET, но код 500
 * и reason -3 (снято на публикации it4 при прогоне стенда).
 */
export const SESSION_GONE_500_POST =
  String.fromCharCode(0xfeff) +
  JSON.stringify({
    "#exception": "{http://v8.1c.ru/8.2/virtual-resource-system}Exception",
    exception: {
      clsid: "580392e6-ba49-4280-ac67-fcd6f2180121",
      reason: -3,
      descr: "Ошибка работы сеанса\nОшибка при выполнении запроса POST к ресурсу /hs/mcp/rpc:",
      "#inner":
        "{http://v8.1c.ru/8.2/managed-application/seancecontextexception}SeanceContextException",
      inner: {
        clsid: "60c686dc-798f-4d17-aadb-a90156a16eb8",
        reason: 1,
        descr:
          "Сеанс отсутствует или удален\nID=f2f8daa8-9081-4f60-9e00-2e8b69a1c492, File=src\\backend\\src\\SeanceContextImpl.cpp(997)",
        category: "00000000000000010000000000",
      },
      category: "00000000000000000000000000",
    },
  });

export type MockMode = "autouse" | "use" | "dontuse";

export interface MockRequest {
  path: string;
  method: string;
  auth: string | undefined;
  cookie: string | undefined;
  ibsession: string | undefined;
  /** Учётка, под которой запрос исполнен обработчиком (undefined — не дошёл до обработчика). */
  servedAs: string | undefined;
  status: number;
  startedAt: number;
  finishedAt: number;
}

export interface OneCMock {
  url: string;
  mode: MockMode;
  requests: MockRequest[];
  /** Сколько раз обработчик HTTP-сервиса реально выполнил JSON-RPC вызов. */
  rpcExecutions: number;
  /** Задержка обработчика (мс) — для параллельности и таймаутов. */
  delayMs: number;
  /** Принудительный ответ на /rpc (обход логики сеансов) — для ошибок без сигнатуры. */
  forceRpc?: { status: number; body: string; contentType: string };
  /** Живые сеансы: значение cookie → учётка. */
  sessions: Map<string, string>;
  /** Убить сеанс на стороне 1С (как по истечению): cookie даст 404. */
  killSession(cookieValue: string): void;
  /** Забыть сеанс без следа: cookie даст 400 «неизвестный сеанс». */
  forgetSession(cookieValue: string): void;
  close(): Promise<void>;
}

function decodeBasic(auth: string | undefined): string | undefined {
  if (!auth?.startsWith("Basic ")) return undefined;
  return Buffer.from(auth.slice(6), "base64").toString("utf8");
}

function cookieValue(header: string | undefined): string | undefined {
  const m = /(?:^|;\s*)ibsession=([^;]+)/i.exec(header ?? "");
  return m?.[1];
}

export async function startOneCMock(mode: MockMode = "autouse"): Promise<OneCMock> {
  const dead = new Set<string>();
  const mock: OneCMock = {
    url: "",
    mode,
    requests: [],
    rpcExecutions: 0,
    delayMs: 0,
    sessions: new Map(),
    killSession(value) {
      mock.sessions.delete(value);
      dead.add(value);
    },
    forgetSession(value) {
      mock.sessions.delete(value);
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf8")));
    req.on("end", () => {
      void handle(req, body, res);
    });
  });

  async function handle(
    req: IncomingMessage,
    body: string,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    const entry: MockRequest = {
      path: req.url ?? "",
      method: req.method ?? "",
      auth: req.headers.authorization,
      cookie: req.headers.cookie,
      ibsession: req.headers.ibsession as string | undefined,
      servedAs: undefined,
      status: 0,
      startedAt: Date.now(),
      finishedAt: 0,
    };
    mock.requests.push(entry);

    const reply = (status: number, text: string, contentType = "application/json") => {
      entry.status = status;
      entry.finishedAt = Date.now();
      res.statusCode = status;
      res.setHeader("content-type", contentType);
      res.end(text);
    };

    let user = decodeBasic(entry.auth)?.split(":")[0];
    const directive = entry.ibsession?.toLowerCase();

    if (mock.mode === "use") {
      const value = cookieValue(entry.cookie);
      if (value !== undefined) {
        const owner = mock.sessions.get(value);
        if (owner === undefined) {
          if (dead.has(value)) {
            // Реальная 1С: GET — 404, POST — 500 с тем же SeanceContextException
            if (entry.method === "POST") {
              reply(500, SESSION_GONE_500_POST);
            } else {
              reply(404, SESSION_GONE_404);
            }
          } else {
            reply(400, SESSION_HEADER_REQUIRED_400, "application/xml; charset=utf-8");
          }
          return;
        }
        // Живой cookie авторизует запрос сам, Authorization не сверяется
        user = owner;
        if (directive === "finish") {
          mock.killSession(value);
          reply(200, JSON.stringify({ status: "ok" }));
          return;
        }
      } else if (directive === "start") {
        if (!user) {
          reply(401, "");
          return;
        }
        const newValue = Buffer.from(randomUUID()).toString("base64");
        mock.sessions.set(newValue, user);
        res.setHeader("set-cookie", `ibsession=${newValue};Path=/it4/;Version=1`);
      } else {
        reply(400, SESSION_HEADER_REQUIRED_400, "application/xml; charset=utf-8");
        return;
      }
    } else if (!user) {
      reply(401, "");
      return;
    }

    if (mock.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, mock.delayMs));
    }
    entry.servedAs = user;

    if (entry.path.endsWith("/health")) {
      reply(200, JSON.stringify({ status: "ok" }));
      return;
    }
    if (entry.path.includes("/files/")) {
      entry.status = 200;
      entry.finishedAt = Date.now();
      res.statusCode = 200;
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", 'attachment; filename="file.bin"');
      res.end("DATA");
      return;
    }
    if (mock.forceRpc) {
      reply(mock.forceRpc.status, mock.forceRpc.body, mock.forceRpc.contentType);
      return;
    }
    mock.rpcExecutions++;
    let id: unknown = null;
    let method = "";
    try {
      const parsed = JSON.parse(body) as { id?: unknown; method?: string };
      id = parsed.id ?? null;
      method = parsed.method ?? "";
    } catch {
      // пустое тело
    }
    const result =
      method === "tools/call"
        ? { content: [{ type: "text", text: `served-as:${user}` }], isError: false }
        : { instructions: "test", tools: [], resources: [], prompts: [], servedAs: user };
    reply(200, JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mock;
}

/** Значение cookie ibsession из записанного запроса мока. */
export function mockCookieValue(r: MockRequest): string | undefined {
  return cookieValue(r.cookie);
}
