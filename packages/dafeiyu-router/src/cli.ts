import { startServer } from "./server";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "../../..");

const port = Number(process.env.DAFEIYU_ROUTER_PORT ?? 8787);
const configPath = process.env.DAFEIYU_ROUTER_CONFIG ?? resolve(projectRoot, "dafeiyu.providers.yml");
const dshCredentialsPath =
  process.env.DAFEIYU_DSH_CREDENTIALS ?? resolve(projectRoot, ".dsh", ".credentials.yaml");

startServer({ port, configPath, dshCredentialsPath });
