import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';

export type IncidentState =
  | 'OPEN'
  | 'INVESTIGATING'
  | 'INVESTIGATION_FAILED'
  | 'REVIEW_REQUIRED'
  | 'MITIGATING'
  | 'RESOLVED'
  | 'DISMISSED';

export interface IncidentStateMachine {
  name: string;
  version: number;
  initial: IncidentState;
  terminal: IncidentState[];
  transitions: Record<IncidentState, IncidentState[]>;
}

export interface ReviewDecisionInput {
  decision: 'accept' | 'modify' | 'reject';
  reason: string;
  revised_summary?: string;
  expected_version: number;
}

function findContractsDir(): string {
  if (process.env.CONTRACTS_DIR) {
    return process.env.CONTRACTS_DIR;
  }
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'packages', 'contracts');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate packages/contracts directory');
}

export const contractsDir = findContractsDir();

const stateMachinePath = path.join(
  contractsDir,
  'state-machines',
  'incident.state-machine.json',
);
export const incidentStateMachine: IncidentStateMachine = JSON.parse(
  fs.readFileSync(stateMachinePath, 'utf8'),
) as IncidentStateMachine;

export function isValidIncidentTransition(
  fromState: IncidentState,
  toState: IncidentState,
): boolean {
  const allowed = incidentStateMachine.transitions[fromState];
  if (!allowed) return false;
  return allowed.includes(toState);
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

const reviewDecisionSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'review-decision.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

export const validateReviewDecision: ValidateFunction<ReviewDecisionInput> =
  ajv.compile<ReviewDecisionInput>(reviewDecisionSchema);

const apiErrorSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'api-error.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

export const validateApiError = ajv.compile(apiErrorSchema);

const incidentSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'incident.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

export const validateIncident = ajv.compile(incidentSchema);

const cursorPageSchema = JSON.parse(
  fs.readFileSync(
    path.join(contractsDir, 'schemas', 'cursor-page.schema.json'),
    'utf8',
  ),
) as Record<string, unknown>;

export const validateCursorPage = ajv.compile(cursorPageSchema);
