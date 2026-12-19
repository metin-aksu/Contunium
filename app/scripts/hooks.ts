// Writes plugin/hooks/hooks.json from src/hooks/plugin.ts (`pnpm hooks`).
// Run it after changing which commands get wrapped.
import { writeFileSync } from "node:fs";
import { pluginHooks } from "../src/hooks/plugin.ts";

writeFileSync(new URL("../plugin/hooks/hooks.json", import.meta.url), `${JSON.stringify(pluginHooks(), null, 2)}\n`);
