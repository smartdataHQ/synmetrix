import { createRequire } from "node:module";

import {
  getDataSources,
  getVersionModelCode,
} from "../src/utils/dataSourceHelpers.js";
import { checkLiveSchemaCompatibility } from "../src/utils/liveSchemaCompatibility.js";

const require = createRequire(import.meta.url);
const compilerVersion = require(
  "@cubejs-backend/schema-compiler/package.json",
).version;

const dataSources = await getDataSources();
// getDataSources lists the models without their code (it is read once per version).
for (const dataSource of dataSources) {
  for (const { versions } of dataSource.branches) {
    for (const version of versions) {
      version.dataschemas = await getVersionModelCode(version.id);
    }
  }
}
const summary = await checkLiveSchemaCompatibility(dataSources);

// This is the complete output contract. Never add tenant, datasource, schema,
// model, query, or compiler-error values to this release-gate record.
console.log(JSON.stringify({ compilerVersion, ...summary }));
if (!summary.compatible) process.exitCode = 1;
