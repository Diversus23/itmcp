/**
 * Точка входа для запуска MCP-прокси сервера.
 */

import { main } from "./main.js";
import { createLogger } from "./logger.js";

const logger = createLogger("process");

// Необработанные ошибки — в журнал в общем формате (с меткой времени и уровнем
// ERROR, чтобы их находил grep), затем завершение: состояние процесса после
// них не гарантировано, Docker перезапустит контейнер
process.on("uncaughtException", (error) => {
  logger.error("Необработанное исключение — процесс завершается", error);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error("Необработанный отказ Promise — процесс завершается", reason);
  process.exit(1);
});

main().catch((error: unknown) => {
  logger.error("Fatal error", error);
  process.exit(1);
});
