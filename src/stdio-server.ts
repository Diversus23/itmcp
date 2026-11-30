/**
 * Stdio сервер для MCP.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMCPProxyServer, prefetchInstructions } from "./mcp-proxy.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";

const logger = createLogger("stdio-server");

export async function runStdioServer(config: Config): Promise<void> {
  logger.info("Запуск MCP сервера в режиме stdio");

  const instructions = await prefetchInstructions(config);

  let clientClosing: Promise<void> | undefined;
  const server = await createMCPProxyServer({
    config,
    onClientClosing: (closing) => {
      clientClosing = closing;
    },
    username: config.onecUsername ?? "",
    password: config.onecPassword,
    instructions,
    // Локальный доверенный запуск: без MCP_SAVE_FILE_DIR ограничений нет
    saveFileAllowedDir: config.saveFileDir,
  });

  const transport = new StdioServerTransport();

  // Graceful shutdown
  const shutdown = async () => {
    logger.info("Получен сигнал завершения, закрытие stdio сервера...");
    await server.close();
    // Завершение сеансов 1С (IBSession: finish) — до выхода процесса, но не дольше 5 с
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      clientClosing,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, 5_000);
      }),
    ]);
    clearTimeout(waitTimer);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  try {
    await server.connect(transport);
    logger.debug("MCP stdio сервер подключен");
  } catch (e) {
    logger.error("Ошибка в stdio сервере", e);
    throw e;
  }
}
