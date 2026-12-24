import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';

const SCHEMAS_DIR = path.resolve(__dirname, '../../../../packages/contracts/schemas');

function loadJson(fileName: string): Record<string, unknown> {
  const fullPath = path.join(SCHEMAS_DIR, fileName);
  return JSON.parse(fs.readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
}

export class DetectionContractValidators {
  private readonly ajv: Ajv2020;
  readonly validateDetectorWindow: ValidateFunction;
  readonly validateAlert: ValidateFunction;
  readonly validateIncident: ValidateFunction;
  readonly validateQueueEnvelope: ValidateFunction;
  readonly validateInvestigationRequest: ValidateFunction;
  readonly validateInvestigationResponse: ValidateFunction;

  constructor() {
    this.ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(this.ajv);

    const evidenceEntrySchema = loadJson('evidence-registry-entry.schema.json');
    this.ajv.addSchema(evidenceEntrySchema);

    this.validateDetectorWindow = this.ajv.compile(loadJson('detector-window.schema.json'));
    this.validateAlert = this.ajv.compile(loadJson('alert.schema.json'));
    this.validateIncident = this.ajv.compile(loadJson('incident.schema.json'));
    this.validateQueueEnvelope = this.ajv.compile(loadJson('queue-event-envelope.schema.json'));
    this.validateInvestigationRequest = this.ajv.compile(
      loadJson('investigation-execute-request.schema.json'),
    );
    this.validateInvestigationResponse = this.ajv.compile(
      loadJson('investigation-response.schema.json'),
    );
  }

  assertValid(validator: ValidateFunction, data: unknown, label: string): void {
    if (!validator(data)) {
      const details = (validator.errors ?? [])
        .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`)
        .join('; ');
      throw new Error(`Contract validation failed for ${label}: ${details}`);
    }
  }
}
