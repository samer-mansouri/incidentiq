import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const schemasDir = path.join(rootDir, "schemas");
const fixturesDir = path.join(rootDir, "fixtures");
const stateMachinesDir = path.join(rootDir, "state-machines");

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(ajv);

const schemaFiles = fs
  .readdirSync(schemasDir)
  .filter((f) => f.endsWith(".schema.json"))
  .sort();

if (schemaFiles.length === 0) {
  throw new Error("No JSON Schema files found.");
}

for (const file of schemaFiles) {
  const raw = JSON.parse(fs.readFileSync(path.join(schemasDir, file), "utf8"));
  ajv.addSchema(raw, raw.$id || file);
}

console.log(`[TS] Compiled ${schemaFiles.length} JSON Schemas (Draft 2020-12 strict).`);

// Validate state machines structure
const smFiles = fs
  .readdirSync(stateMachinesDir)
  .filter((f) => f.endsWith(".state-machine.json"))
  .sort();
for (const file of smFiles) {
  const sm = JSON.parse(fs.readFileSync(path.join(stateMachinesDir, file), "utf8"));
  const states = new Set(Object.keys(sm.transitions));
  if (!states.has(sm.initial)) {
    throw new Error(`${file}: initial state ${sm.initial} missing from transitions`);
  }
  for (const [from, targets] of Object.entries(sm.transitions)) {
    for (const target of targets) {
      if (!states.has(target)) {
        throw new Error(`${file}: transition ${from} -> ${target} references unknown state`);
      }
    }
  }
}
console.log(`[TS] Verified ${smFiles.length} state machines.`);

// Validate fixtures (valid must pass, invalid must fail)
const fixtureManifest = JSON.parse(
  fs.readFileSync(path.join(fixturesDir, "manifest.json"), "utf8"),
);
let passed = 0;
for (const entry of fixtureManifest.cases) {
  const validate = ajv.getSchema(entry.schema_id);
  if (!validate) {
    throw new Error(`Missing schema ${entry.schema_id} for fixture ${entry.name}`);
  }
  const ok = Boolean(validate(entry.payload));
  if (ok !== entry.expect_valid) {
    throw new Error(
      `[TS] Fixture '${entry.name}' mismatch: expected valid=${entry.expect_valid}, got ${ok} errors=${JSON.stringify(validate.errors)}`,
    );
  }
  passed += 1;
}
console.log(`[TS] OK: ${passed}/${fixtureManifest.cases.length} contract fixture checks passed.`);
