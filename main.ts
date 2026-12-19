import process from "node:process";

import { getConfig } from "./src/config.ts";
import { logger } from "./src/log.ts";
import { createServer } from "./src/server/server.ts";

const config = await getConfig();
const s = createServer(config);
logger("server").info(`[${process.pid}] Listening on ${s.hostname}:${s.port}`);
