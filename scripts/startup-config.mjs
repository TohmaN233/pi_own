import { parseStartupConfig } from "../apps/pi-web/lib/startup-config.ts";

process.stdout.write(`${JSON.stringify(parseStartupConfig(process.argv[2] ?? process.env.PI_ENABLED_MODE_MODULES))}\n`);
