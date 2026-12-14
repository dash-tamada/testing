import { secretsModule } from "@/lib/scan/secrets/scanner";
import { dependenciesModule } from "@/lib/scan/dependencies/module";
import { structureModule } from "@/lib/scan/structure/module";
import { apiModule } from "@/lib/scan/api/module";
import { e2eModule } from "@/lib/scan/e2e/module";
import { uiModule } from "@/lib/scan/ui/module";
import { loadModule } from "@/lib/scan/load/module";
import { featuresModule } from "@/lib/scan/features/module";
import { securityModule } from "@/lib/scan/security/module";
import type { ModuleId, ScanModule } from "@/lib/scan/types";

/** Registered modules, in run order. A new module = one entry here (ARD: extensibility). */
export const MODULES: ScanModule[] = [secretsModule, dependenciesModule, structureModule, apiModule, e2eModule, uiModule, loadModule, securityModule, featuresModule];
export const MODULE_IDS = MODULES.map((m) => m.id);
/** What a scan runs when nobody picked: everything except opt-in modules (load). */
export const DEFAULT_MODULE_IDS = MODULES.filter((m) => m.defaultOn !== false).map((m) => m.id);

export function parseModules(input: unknown): ModuleId[] {
  const list = Array.isArray(input) ? input : typeof input === "string" ? input.split(",") : DEFAULT_MODULE_IDS;
  const ids = MODULE_IDS.filter((id) => list.includes(id));
  return ids.length ? ids : DEFAULT_MODULE_IDS;
}

/** Modules planned for later phases, shown greyed out in the UI. */
export const UPCOMING: string[] = [];
