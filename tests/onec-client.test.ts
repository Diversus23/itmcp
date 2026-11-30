import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OneCClient,
  OneCConnectionError,
  OneCHttpError,
  formatOneCError,
} from "../src/onec-client.js";
import { setLogLevel } from "../src/logger.js";
import {
  startOneCMock,
  mockCookieValue,
  SESSION_GONE_404,
  SESSION_GONE_500_POST,
  type OneCMock,
} from "./onec-mock.js";

interface MockResponse {
  status: number;
  json?: unknown;
  raw?: string;
  contentType?: string;
}

interface CapturedRequest {
  url?: string;
  method?: string;
  auth?: string;
  body: string;
}

let server: Server;
let baseUrl: string;
let lastRequest: CapturedRequest;
let responder: (req: CapturedRequest) => MockResponse;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      lastRequest = {
        url: req.url,
        method: req.method,
        auth: req.headers.authorization,
        body,
      };
      const r = responder(lastRequest);
      res.statusCode = r.status;
      res.setHeader("content-type", r.contentType ?? "application/json");
      res.end(r.raw ?? JSON.stringify(r.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Страница ошибки IIS 10 (локаль ru-RU), как её отдаёт сломанная публикация 1С. */
const IIS_PAGE_RU = `<!DOCTYPE html>
<html><head><title>Подробные данные об ошибке IIS 10.0 — 500.0 — Internal Server Error</title>
<style type="text/css">body{margin:0;font-size:.7em;}</style></head>
<body><div id="content"><div class="content-container"><h3>Ошибка HTTP 500.0 — Internal Server Error</h3>
<h4>Невозможно отобразить эту страницу ввиду того, что произошла внутренняя ошибка сервера.</h4></div>
<div class="content-container"><fieldset><h2>Подробные сведения об ошибке:</h2>
<div id="details-left"><table border="0" cellpadding="0" cellspacing="0">
<tr class="alt"><th>Модуль</th><td>nbsp;&nbsp;&nbsp;IsapiModule</td></tr>
<tr><th>Уведомление</th><td>&nbsp;&nbsp;&nbsp;ExecuteRequestHandler</td></tr>
<tr class="alt"><th>Обработчик</th><td>&nbsp;&nbsp;&nbsp;1C Web-service Extension</td></tr>
<tr><th>Код ошибки</th><td>&nbsp;&nbsp;&nbsp;0x80004005</td></tr>
</table></div>
<div id="details-right"><table border="0" cellpadding="0" cellspacing="0">
<tr class="alt"><th>Запрошенный URL-адрес</th><td>&nbsp;&nbsp;&nbsp;http://192.168.88.103:80/tracker/hs/mcp/health</td></tr>
<tr><th>Физический путь</th><td>&nbsp;&nbsp;&nbsp;C:\\inetpub\\wwwroot\\tracker\\hs\\mcp\\health</td></tr>
<tr class="alt"><th>Метод входа</th><td>&nbsp;&nbsp;&nbsp;Анонимная</td></tr>
</table></div></fieldset></div></div></body></html>`;

/** Та же страница IIS в английской локали. */
const IIS_PAGE_EN = IIS_PAGE_RU.replace("Модуль", "Module")
  .replace("Уведомление", "Notification")
  .replace("Обработчик", "Handler")
  .replace("Код ошибки", "Error Code")
  .replace("Запрошенный URL-адрес", "Requested URL")
  .replace("Физический путь", "Physical Path")
  .replace("Метод входа", "Logon Method");

describe("OneCClient.buildServiceUrl", () => {
  it("нормализует слэши и собирает путь /hs/<root>", () => {
    expect(OneCClient.buildServiceUrl("http://host/base/", "/mcp/")).toBe(
      "http://host/base/hs/mcp",
    );
  });
});

describe("OneCClient — health", () => {
  it("checkHealth возвращает true при {status:'ok'}", async () => {
    responder = () => ({ status: 200, json: { status: "ok" } });
    const client = new OneCClient(baseUrl, "admin", "pass");
    await expect(client.checkHealth()).resolves.toBe(true);
    await client.close();
  });

  it("формирует корректный Basic Auth заголовок", async () => {
    responder = () => ({ status: 200, json: { status: "ok" } });
    const client = new OneCClient(baseUrl, "admin", "secret");
    await client.checkHealth();
    const expected = "Basic " + Buffer.from("admin:secret").toString("base64");
    expect(lastRequest.auth).toBe(expected);
    await client.close();
  });

  it("checkHealth бросает при HTTP 503", async () => {
    responder = () => ({ status: 503, json: {} });
    const client = new OneCClient(baseUrl, "a", "b");
    await expect(client.checkHealth()).rejects.toThrow(/HTTP 503/);
    await client.close();
  });

  it("checkHealth бросает, если статус не 'ok'", async () => {
    responder = () => ({ status: 200, json: { status: "degraded" } });
    const client = new OneCClient(baseUrl, "a", "b");
    await expect(client.checkHealth()).rejects.toThrow(/not healthy/);
    await client.close();
  });
});

describe("OneCClient — подробности HTTP-ошибок", () => {
  async function healthError(r: MockResponse): Promise<OneCHttpError> {
    responder = () => r;
    const client = new OneCClient(baseUrl, "a", "b");
    try {
      await client.checkHealth();
    } catch (e) {
      expect(e).toBeInstanceOf(OneCHttpError);
      return e as OneCHttpError;
    } finally {
      await client.close();
    }
    throw new Error("checkHealth не бросил исключение");
  }

  it("страница IIS: в сообщении модуль, обработчик и код ошибки, без путей и адресов", async () => {
    const err = await healthError({ status: 500, raw: IIS_PAGE_RU, contentType: "text/html" });
    expect(err.statusCode).toBe(500);
    expect(err.message).toBe("HTTP 500: IsapiModule / 1C Web-service Extension / 0x80004005");
    expect(err.message).not.toMatch(/inetpub|192\.168/);
  });

  it("страница IIS: полные подробности (путь, URL) доступны в detail для лога", async () => {
    const err = await healthError({ status: 500, raw: IIS_PAGE_RU, contentType: "text/html" });
    expect(err.detail).toContain("C:\\inetpub\\wwwroot\\tracker\\hs\\mcp\\health");
    expect(err.detail).toContain("http://192.168.88.103:80/tracker/hs/mcp/health");
  });

  it("страница IIS в английской локали разбирается так же", async () => {
    const err = await healthError({ status: 500, raw: IIS_PAGE_EN, contentType: "text/html" });
    expect(err.message).toBe("HTTP 500: IsapiModule / 1C Web-service Extension / 0x80004005");
  });

  it("текстовое тело ошибки 1С попадает в сообщение", async () => {
    const err = await healthError({
      status: 500,
      raw: "Информационная база заблокирована\r\nдля обновления",
      contentType: "text/plain; charset=utf-8",
    });
    expect(err.message).toBe("HTTP 500: Информационная база заблокирована для обновления");
  });

  it("JSON-тело: берётся error.message", async () => {
    const err = await healthError({
      status: 502,
      json: { error: { code: -1, message: "upstream down" } },
    });
    expect(err.statusCode).toBe(502);
    expect(err.message).toBe("HTTP 502: upstream down");
  });

  it("пустое тело: остаётся прежний короткий текст", async () => {
    const err = await healthError({ status: 500, raw: "", contentType: "text/plain" });
    expect(err.message).toBe("HTTP 500");
  });

  it("HTML без полей IIS: берётся заголовок страницы", async () => {
    const err = await healthError({
      status: 503,
      raw: "<html><head><title>Service Unavailable</title></head><body><p>try later</p></body></html>",
      contentType: "text/html",
    });
    expect(err.message).toBe("HTTP 503: Service Unavailable");
  });

  it("длинное тело обрезается в сообщении, но не теряется в detail", async () => {
    const err = await healthError({
      status: 500,
      raw: "x".repeat(10_000),
      contentType: "text/plain",
    });
    expect(err.message.length).toBeLessThanOrEqual(400);
    expect(err.detail?.length).toBeGreaterThan(err.message.length);
  });

  it("401 тоже типизирован: statusCode доступен без разбора текста", async () => {
    const err = await healthError({ status: 401, raw: "", contentType: "text/plain" });
    expect(err.statusCode).toBe(401);
  });

  it("callRpc при HTTP 500 даёт ту же подробную ошибку", async () => {
    responder = () => ({ status: 500, raw: IIS_PAGE_RU, contentType: "text/html" });
    const client = new OneCClient(baseUrl, "a", "b");
    await expect(client.callRpc("tools/list")).rejects.toMatchObject({
      statusCode: 500,
      message: "HTTP 500: IsapiModule / 1C Web-service Extension / 0x80004005",
    });
    await client.close();
  });
});

describe("OneCClient — JSON-RPC", () => {
  it("callRpc отправляет валидный JSON-RPC 2.0 POST и возвращает result", async () => {
    responder = () => ({
      status: 200,
      json: { jsonrpc: "2.0", id: 1, result: { ok: true } },
    });
    const client = new OneCClient(baseUrl, "a", "b");
    const result = await client.callRpc("tools/list", { foo: "bar" });
    expect(result).toEqual({ ok: true });

    const sent = JSON.parse(lastRequest.body) as Record<string, unknown>;
    expect(sent.jsonrpc).toBe("2.0");
    expect(sent.method).toBe("tools/list");
    expect(sent.params).toEqual({ foo: "bar" });
    expect(lastRequest.method).toBe("POST");
    await client.close();
  });

  it("callRpc пробрасывает JSON-RPC ошибку как исключение", async () => {
    responder = () => ({
      status: 200,
      json: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } },
    });
    const client = new OneCClient(baseUrl, "a", "b");
    await expect(client.callRpc("x")).rejects.toThrow(/boom/);
    await client.close();
  });

  it("callRpc бросает на невалидном JSON-ответе", async () => {
    responder = () => ({ status: 200, raw: "<html>not json</html>" });
    const client = new OneCClient(baseUrl, "a", "b");
    await expect(client.callRpc("x")).rejects.toThrow(/Невалидный JSON/);
    await client.close();
  });

  it("listTools подставляет дефолты description и inputSchema", async () => {
    responder = () => ({
      status: 200,
      json: { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "t1" }] } },
    });
    const client = new OneCClient(baseUrl, "a", "b");
    const { tools } = await client.listTools();
    expect(tools[0]).toMatchObject({ name: "t1", description: "", inputSchema: {} });
    await client.close();
  });

  it("callTool маппит text и image контент", async () => {
    responder = () => ({
      status: 200,
      json: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            { type: "text", text: "hi" },
            { type: "image", data: "AAA", mimeType: "image/jpeg" },
          ],
          isError: false,
        },
      },
    });
    const client = new OneCClient(baseUrl, "a", "b");
    const res = await client.callTool("tool", {});
    expect(res.content).toEqual([
      { type: "text", text: "hi" },
      { type: "image", data: "AAA", mimeType: "image/jpeg" },
    ]);
    expect(res.isError).toBe(false);
    await client.close();
  });
});

describe("OneCClient — жизненный цикл", () => {
  it("после close() запросы бросают исключение", async () => {
    responder = () => ({ status: 200, json: { status: "ok" } });
    const client = new OneCClient(baseUrl, "a", "b");
    await client.close();
    await expect(client.checkHealth()).rejects.toThrow(/закрыт/);
  });
});

describe("OneCClient — подсказки к ошибкам", () => {
  async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    throw new Error("ожидалось исключение");
  }

  async function healthError(r: MockResponse): Promise<OneCHttpError> {
    responder = () => r;
    const client = new OneCClient(baseUrl, "a", "b");
    try {
      return (await catchError(() => client.checkHealth())) as OneCHttpError;
    } finally {
      await client.close();
    }
  }

  it("500 от IsapiModule: подсказка про публикацию базы на веб-сервере", async () => {
    const err = await healthError({ status: 500, raw: IIS_PAGE_RU, contentType: "text/html" });
    expect(err.hint).toMatch(/необходимо опубликовать на веб-сервере/);
    expect(err.hint).toMatch(/wsisapi\.dll/);
  });

  it("formatOneCError склеивает текст ошибки и подсказку", async () => {
    const err = await healthError({ status: 500, raw: IIS_PAGE_RU, contentType: "text/html" });
    const text = formatOneCError(err);
    expect(text).toContain("HTTP 500: IsapiModule / 1C Web-service Extension / 0x80004005");
    expect(text).toContain(err.hint);
  });

  it("404: подсказка про MCP_ONEC_URL, MCP_ONEC_SERVICE_ROOT и HTTP-сервис", async () => {
    const err = await healthError({ status: 404, raw: "", contentType: "text/plain" });
    expect(err.hint).toMatch(/MCP_ONEC_URL/);
    expect(err.hint).toMatch(/MCP_ONEC_SERVICE_ROOT/);
  });

  it("502/503/504: подсказка про веб-сервер или прокси перед 1С", async () => {
    for (const status of [502, 503, 504]) {
      const err = await healthError({ status, raw: "", contentType: "text/plain" });
      expect(err.hint, `status ${status}`).toMatch(/веб-сервер/);
    }
  });

  it("500 не от IIS: подсказка про журнал регистрации 1С", async () => {
    const err = await healthError({
      status: 500,
      raw: "Ошибка в модуле HTTP-сервиса",
      contentType: "text/plain",
    });
    expect(err.hint).toMatch(/журнале регистрации/);
  });

  it("401 — это отказ в доступе, а не сбой: подсказки нет", async () => {
    const err = await healthError({ status: 401, raw: "", contentType: "text/plain" });
    expect(err.hint).toBeUndefined();
  });

  it("отказ в соединении: типизированная ошибка с кодом и подсказкой, без адреса в message", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const client = new OneCClient(`http://127.0.0.1:${port}`, "a", "b");
    const err = (await catchError(() => client.checkHealth())) as OneCConnectionError;
    await client.close();

    expect(err).toBeInstanceOf(OneCConnectionError);
    expect(err.code).toBe("ECONNREFUSED");
    expect(err.message).toContain("ECONNREFUSED");
    expect(err.message).not.toContain("127.0.0.1");
    expect(err.hint).toMatch(/MCP_ONEC_URL/);
  });

  it("сервер не отвечает вовремя: ошибка с кодом таймаута и подсказкой про сеть", async () => {
    const silent = createServer(() => {
      // соединение принято, ответа нет
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const port = (silent.address() as AddressInfo).port;

    const client = new OneCClient(`http://127.0.0.1:${port}`, "a", "b", "mcp", 150);
    const err = (await catchError(() => client.checkHealth())) as OneCConnectionError;
    await client.close();
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));

    expect(err).toBeInstanceOf(OneCConnectionError);
    expect(err.code).toMatch(/TIMEOUT/);
    expect(err.hint).toMatch(/не отвечает/);
  });

  it("formatOneCError для чужих ошибок возвращает только сообщение, без стека и путей", () => {
    const e = new Error("boom");
    expect(formatOneCError(e)).toBe("boom");
    expect(formatOneCError("plain")).toBe("plain");
  });
});

// =============================================
// Сеансы 1С: IBSession / cookie ibsession
// =============================================

describe("OneCClient — сеансы 1С (IBSession)", () => {
  let mock: OneCMock;

  afterEach(async () => {
    await mock?.close();
  });

  const rpcRequests = () => mock.requests.filter((r) => r.path.endsWith("/rpc"));

  it("autouse: первый запрос несёт IBSession: start, дальше запросы как раньше — без IBSession и cookie", async () => {
    mock = await startOneCMock("autouse");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    await client.callRpc("tools/list");
    await client.callRpc("tools/list");
    await client.close();

    expect(mock.requests).toHaveLength(3); // ни пробных, ни finish-запросов
    const [first, ...rest] = mock.requests;
    expect(first.ibsession).toBe("start");
    for (const r of rest) {
      expect(r.ibsession).toBeUndefined();
      expect(r.cookie).toBeUndefined();
    }
  });

  it("use: сеанс открывается start, дальше запросы несут cookie, close() завершает сеанс finish", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    await client.callRpc("tools/list");
    expect(mock.sessions.size).toBe(1);
    const [cookie] = [...mock.sessions.keys()];

    await client.close();

    const [first, second, finish] = mock.requests;
    expect(first.ibsession).toBe("start");
    expect(mockCookieValue(second)).toBe(cookie);
    expect(second.ibsession).toBeUndefined();
    expect(finish.ibsession).toBe("finish");
    expect(mockCookieValue(finish)).toBe(cookie);
    expect(mock.sessions.size).toBe(0);
  });

  it("use: истёкший сеанс (SeanceContextException, на POST — 500) — один повтор с новым сеансом, вызов исполнен один раз", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    const [cookie] = [...mock.sessions.keys()];
    mock.killSession(cookie);

    const before = mock.rpcExecutions;
    const result = await client.callTool("whoami", {});
    expect(result.isError).toBe(false);
    expect(mock.rpcExecutions - before).toBe(1);

    const last2 = rpcRequests().slice(-2);
    expect(last2[0].status).toBe(500); // POST: реальная 1С отвечает 500, не 404
    expect(last2[1].ibsession).toBe("start");
    expect(mockCookieValue(last2[1])).toBeUndefined(); // start без cookie мёртвого сеанса
    await client.close();
  });

  it("use: неизвестный сеанс (400 без заголовка управления) — один повтор с новым сеансом", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    const [cookie] = [...mock.sessions.keys()];
    mock.forgetSession(cookie);

    await expect(client.callRpc("tools/list")).resolves.toBeDefined();
    const last2 = rpcRequests().slice(-2);
    expect(last2[0].status).toBe(400);
    expect(last2[1].ibsession).toBe("start");
    await client.close();
  });

  it("повтор не зацикливается: вторая подряд потеря сеанса уходит наверх с понятной подсказкой", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list"); // сеанс открыт
    // Дальше 1С на любой вызов отвечает «сеанса нет»: и в живом сеансе, и в новом
    mock.forceRpc = { status: 404, body: SESSION_GONE_404, contentType: "application/json" };
    const before = rpcRequests().length;
    const err = (await client.callRpc("tools/list").catch((e: unknown) => e)) as OneCHttpError;
    expect(err).toBeInstanceOf(OneCHttpError);
    expect(err.statusCode).toBe(404);
    const attempts = rpcRequests().slice(before);
    expect(attempts).toHaveLength(2); // попытка в сеансе + один повтор со start, без третьей
    expect(attempts[1].ibsession).toBe("start");
    expect(err.message).toContain("Сеанс отсутствует или удален");
    expect(err.hint).not.toMatch(/MCP_ONEC_SERVICE_ROOT/);
    expect(err.hint).toMatch(/сеанс/i);
    await client.close();
  });

  it("пул > 1: после простоя все сеансы мертвы — повтор открывает новый, а не берёт другой мёртвый", async () => {
    mock = await startOneCMock("use");
    mock.delayMs = 50;
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { poolSize: 3 });
    await Promise.all([
      client.callRpc("tools/list"),
      client.callRpc("tools/list"),
      client.callRpc("tools/list"),
    ]);
    expect(mock.sessions.size).toBe(3);
    mock.delayMs = 0;
    for (const value of [...mock.sessions.keys()]) mock.killSession(value);

    const before = rpcRequests().length;
    await expect(client.callTool("whoami", {})).resolves.toMatchObject({ isError: false });
    const attempts = rpcRequests().slice(before);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].ibsession).toBe("start");
    await client.close();
  });

  it("«сеанс завершён» без cookie (AutoUse) не повторяется: обработчик мог уже отработать", async () => {
    mock = await startOneCMock("autouse");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list"); // 1С не выдала cookie — клиент без сеансов
    mock.forceRpc = { status: 500, body: SESSION_GONE_500_POST, contentType: "application/json" };
    const before = rpcRequests().length;
    const err = (await client.callRpc("tools/list").catch((e: unknown) => e)) as OneCHttpError;
    expect(err).toBeInstanceOf(OneCHttpError);
    expect(err.statusCode).toBe(500);
    const attempts = rpcRequests().slice(before);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].ibsession).toBeUndefined(); // слот без сеанса, не start
    await client.close();
  });

  it("404 без сигнатуры сеанса не повторяется и сохраняет подсказку про HTTP-сервис", async () => {
    mock = await startOneCMock("autouse");
    mock.forceRpc = { status: 404, body: "", contentType: "text/plain" };
    const client = new OneCClient(mock.url, "alice", "pa");
    const err = (await client.callRpc("tools/list").catch((e: unknown) => e)) as OneCHttpError;
    expect(err.statusCode).toBe(404);
    expect(rpcRequests()).toHaveLength(1);
    expect(err.hint).toMatch(/MCP_ONEC_SERVICE_ROOT/);
    await client.close();
  });

  it("сервис перевели в use на лету: клиент без сеансов переходит на сеансы с одним повтором", async () => {
    mock = await startOneCMock("autouse");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    await client.callRpc("tools/list");
    mock.mode = "use";

    const before = mock.rpcExecutions;
    await client.callRpc("tools/list");
    expect(mock.rpcExecutions - before).toBe(1);
    const last2 = rpcRequests().slice(-2);
    expect(last2[0].status).toBe(400);
    expect(last2[1].ibsession).toBe("start");

    await client.callRpc("tools/list");
    expect(mockCookieValue(rpcRequests().at(-1)!)).toBeDefined();
    await client.close();
  });

  it("401 на start не переводит клиента в режим без сеансов", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "", "");
    await expect(client.callRpc("tools/list")).rejects.toBeInstanceOf(OneCHttpError);
    await expect(client.callRpc("tools/list")).rejects.toBeInstanceOf(OneCHttpError);
    expect(rpcRequests().every((r) => r.ibsession === "start")).toBe(true);
    await client.close();
  });

  it("пул: параллельные вызовы занимают не больше poolSize сеансов и все завершаются", async () => {
    mock = await startOneCMock("use");
    mock.delayMs = 60;
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { poolSize: 2 });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => client.callTool("whoami", {})),
    );
    expect(results.every((r) => !r.isError)).toBe(true);
    const starts = rpcRequests().filter((r) => r.ibsession === "start");
    expect(starts).toHaveLength(2);
    expect(mock.sessions.size).toBe(2);
    await client.close();
    expect(mock.sessions.size).toBe(0);
  });

  it("максимальный срок: старый сеанс закрывается finish, следующий запрос открывает новый", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { maxAgeMs: 50 });
    await client.callRpc("tools/list");
    const [oldCookie] = [...mock.sessions.keys()];
    await new Promise((resolve) => setTimeout(resolve, 80));
    await client.callRpc("tools/list");
    expect(rpcRequests().at(-1)!.ibsession).toBe("start");

    // finish старого сеанса уходит в фоне; close() дожидается фоновых закрытий
    await client.close();
    const finishes = mock.requests.filter((r) => r.ibsession === "finish");
    expect(finishes.map((r) => mockCookieValue(r))).toContain(oldCookie);
    expect(mock.sessions.has(oldCookie)).toBe(false);
  });

  it("close() при запросе в полёте: запрос завершается, затем finish", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    mock.delayMs = 100;
    const inFlight = client.callTool("whoami", {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closing = client.close();
    await expect(inFlight).resolves.toMatchObject({ isError: false });
    await closing;

    const call = rpcRequests().at(-1)!;
    const finish = mock.requests.find((r) => r.ibsession === "finish")!;
    expect(finish).toBeDefined();
    expect(finish.startedAt).toBeGreaterThanOrEqual(call.finishedAt);
    await expect(client.callRpc("tools/list")).rejects.toThrow(/закрыт/);
  });

  it("таймаут запроса не повторяется", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 150);
    await client.callRpc("tools/list");
    mock.delayMs = 3000;
    const err = await client.callRpc("tools/list").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OneCConnectionError);
    expect(rpcRequests()).toHaveLength(2);
    mock.delayMs = 0;
    await client.close();
  });

  it("MCP_ONEC_SESSION_MANAGEMENT=off: заголовков сеанса нет; сервису в use нужна подсказка", async () => {
    mock = await startOneCMock("autouse");
    const off = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { management: "off" });
    await off.callRpc("tools/list");
    await off.callRpc("tools/list");
    expect(mock.requests.every((r) => r.ibsession === undefined && r.cookie === undefined)).toBe(
      true,
    );

    mock.mode = "use";
    const err = (await off.callRpc("tools/list").catch((e: unknown) => e)) as OneCHttpError;
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("Не указан заголовок управления сеансами");
    expect(err.hint).toMatch(/MCP_ONEC_SESSION_MANAGEMENT/);
    await off.close();
  });

  it("сеансы двух учёток не пересекаются: каждый запрос исполнен под своей учёткой", async () => {
    mock = await startOneCMock("use");
    const alice = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { poolSize: 2 });
    const bob = new OneCClient(mock.url, "bob", "pb", "mcp", 5000, { poolSize: 2 });
    const calls = Array.from({ length: 8 }, (_, i) =>
      (i % 2 ? bob : alice).callTool("whoami", {}).then((r) => ({ i, text: r.content[0]?.text })),
    );
    for (const { i, text } of await Promise.all(calls)) {
      expect(text).toBe(`served-as:${i % 2 ? "bob" : "alice"}`);
    }
    for (const r of rpcRequests()) {
      const value = mockCookieValue(r);
      const authUser = Buffer.from((r.auth ?? "Basic ").slice(6), "base64")
        .toString("utf8")
        .split(":")[0];
      if (value) expect(r.servedAs).toBe(authUser);
    }
    await alice.close();
    await bob.close();
  });

  it("cookie сеанса не попадает в лог", async () => {
    mock = await startOneCMock("use");
    setLogLevel("DEBUG");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const password = "secret-pass-54293";
      const client = new OneCClient(mock.url, "alice", password);
      await client.callRpc("tools/list");
      const cookies = [...mock.sessions.keys()];
      mock.killSession(cookies[0]);
      await client.callRpc("tools/list"); // ветка «сеанс завершён» с повтором
      cookies.push(...mock.sessions.keys());
      mock.forceRpc = { status: 500, body: "boom", contentType: "text/plain" };
      await client.callRpc("tools/list").catch(() => undefined); // ветка ошибки 1С
      mock.forceRpc = undefined;
      await client.close();
      const log = spy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(log).toContain("alice");
      expect(log).toContain("повторяется с новым сеансом");
      for (const value of cookies) expect(log).not.toContain(value);
      expect(log).not.toContain(password);
      expect(log).not.toContain(Buffer.from(`alice:${password}`).toString("base64"));
    } finally {
      spy.mockRestore();
      setLogLevel("ERROR");
    }
  });

  it("checkHealth в use открывает сеанс сам, без лишних запросов", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await expect(client.checkHealth()).resolves.toBe(true);
    await client.close();
    expect(mock.requests.map((r) => r.ibsession)).toEqual(["start", "finish"]);
  });

  it("downloadFile несёт cookie сеанса и восстанавливается после потери сеанса", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    await client.callRpc("tools/list");
    const [cookie] = [...mock.sessions.keys()];
    const dir = await mkdtemp(join(tmpdir(), "onec-dl-"));
    try {
      const first = await client.downloadFile("ref_files_1", undefined, dir);
      expect(first.size).toBe(4);
      const dl = mock.requests.filter((r) => r.path.includes("/files/"));
      expect(mockCookieValue(dl[0])).toBe(cookie);

      mock.killSession(cookie);
      const second = await client.downloadFile("ref_files_2", undefined, dir);
      expect(second.size).toBe(4);
      const dl2 = mock.requests.filter((r) => r.path.includes("/files/"));
      expect(dl2.at(-2)!.status).toBe(404);
      expect(dl2.at(-1)!.ibsession).toBe("start");
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// =============================================
// Аудит безопасности: сеансы после сбоев, file_id, журнал аномалий
// =============================================

describe("OneCClient — сбои и журнал аномалий", () => {
  let mock: OneCMock;

  afterEach(async () => {
    await mock?.close();
    setLogLevel("ERROR");
  });

  function captureLog(level: string): { lines: () => string[]; restore: () => void } {
    setLogLevel(level);
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return {
      lines: () => spy.mock.calls.map((c) => String(c[0])),
      restore: () => spy.mockRestore(),
    };
  }

  it("таймаут в сеансе: сеанс не возвращается в пул, следующий запрос открывает новый", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 150);
    await client.callRpc("tools/list");
    const [stuck] = [...mock.sessions.keys()];

    mock.delayMs = 1500;
    await expect(client.callRpc("tools/list")).rejects.toBeInstanceOf(OneCConnectionError);
    mock.delayMs = 0;

    // Сеанс, в котором 1С, возможно, ещё исполняет запрос, больше не выдаётся:
    // иначе следующий вызов встал бы в очередь 1С за зависшим и тоже упал по таймауту
    await client.callRpc("tools/list");
    const rpc = mock.requests.filter((r) => r.path.endsWith("/rpc"));
    expect(rpc.at(-1)!.ibsession).toBe("start");
    expect(mockCookieValue(rpc.at(-1)!)).toBeUndefined();

    await client.close();
    const finishes = mock.requests.filter((r) => r.ibsession === "finish");
    expect(finishes.map((r) => mockCookieValue(r))).toContain(stuck);
  });

  it("таймаут в сеансе пишется в WARNING с логином и тегом сеанса", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 150);
    await client.callRpc("tools/list");
    const log = captureLog("WARNING");
    try {
      mock.delayMs = 1500;
      await client.callRpc("tools/list").catch(() => {});
      mock.delayMs = 0;
      const line = log.lines().find((l) => l.includes("Сеанс 1С выведен из пула"));
      expect(line).toBeDefined();
      expect(line).toContain("WARNING");
      expect(line).toContain("user=alice");
    } finally {
      log.restore();
      await client.close();
    }
  });

  it("file_id из точек отклоняется до запроса в 1С", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa");
    const dir = await mkdtemp(join(tmpdir(), "onec-dl-"));
    try {
      for (const bad of ["..", ".", "", "a/../b"]) {
        await expect(client.downloadFile(bad, undefined, dir)).rejects.toThrow(/file_id/);
      }
      expect(mock.requests.filter((r) => r.path.includes("/files/"))).toHaveLength(0);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("отказ 1С в доступе (401) на рабочем запросе пишется в WARNING с логином", async () => {
    responder = () => ({ status: 401, raw: "" });
    const client = new OneCClient(baseUrl, "bob", "pw");
    const log = captureLog("WARNING");
    try {
      const err = await client.callRpc("tools/list").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OneCHttpError);
      const line = log.lines().find((l) => l.includes("1С отказала в доступе"));
      expect(line).toBeDefined();
      expect(line).toContain("user=bob");
      expect(line).toContain("HTTP 401");
    } finally {
      log.restore();
      await client.close();
    }
  });

  it("смену публикации с use на AutoUse видно в INFO; первое определение режима — нет", async () => {
    mock = await startOneCMock("use");
    const client = new OneCClient(mock.url, "alice", "pa", "mcp", 5000, { maxAgeMs: 50 });
    const log = captureLog("INFO");
    try {
      await client.callRpc("tools/list");
      await new Promise((resolve) => setTimeout(resolve, 80));
      mock.mode = "autouse";
      await client.callRpc("tools/list");
      const switched = log.lines().filter((l) => l.includes("без управления сеансами"));
      expect(switched).toHaveLength(1);
      expect(switched[0]).toContain("INFO");
      expect(switched[0]).toContain("user=alice");

      // Обычная публикация AutoUse: определение режима при первом запросе — не событие
      const quiet = new OneCClient(mock.url, "carol", "pc");
      await quiet.callRpc("tools/list");
      await quiet.close();
      expect(log.lines().filter((l) => l.includes("user=carol"))).toHaveLength(0);
    } finally {
      log.restore();
      await client.close();
    }
  });
});
