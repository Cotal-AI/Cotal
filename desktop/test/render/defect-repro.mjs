import { scenarios } from './fixtures.mjs';
import { regressionCases } from './regressions.mjs';

scenarios.splice(0, scenarios.length, ...regressionCases());
await import('./run.mjs');
