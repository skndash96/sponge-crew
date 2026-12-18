import type { Workers } from '../pipeline/contracts.js';
import { probe } from './baseliner.js';
import { createExplorer } from './explorer.js';
import { fix } from './fixer.js';
import type { ScriptDelivery } from './prepareScripts.js';
import { report } from './reporter.js';
import { createSoaker } from './soaker.js';
import type { RouteAnalyzer } from './tirionExplorer.js';

export function createStubWorkers(appDir: string, delivery?: ScriptDelivery, analyze?: RouteAnalyzer): Workers {
  return {
    explore: createExplorer(appDir, analyze),
    ...createSoaker(appDir, delivery),
    probe,
    fix,
    report,
  };
}
