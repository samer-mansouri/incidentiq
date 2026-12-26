import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import { HttpStatus } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ApiException } from './api-exception';
import { contractsDir } from './contracts';

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
const ID = 'https://incidentiq.local/schemas/';

for (const name of ['trace-span', 'span-batch', 'infra-event', 'infra-event-batch', 'deployment-record', 'tool-result']) {
  ajv.addSchema(
    JSON.parse(fs.readFileSync(path.join(contractsDir, 'schemas', `${name}.schema.json`), 'utf8')) as object,
  );
}

/** Validates against a shared contract or throws a 400 that names the failing paths, never their values. */
export function assertContract<T>(name: string, value: unknown): T {
  const validate = ajv.getSchema(`${ID}${name}.schema.json`) as ValidateFunction<T>;
  if (!validate(value)) {
    const errors = (validate.errors ?? [])
      .slice(0, 10)
      .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`);
    throw new ApiException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', `Body does not match ${name}`, { errors });
  }
  return value;
}
