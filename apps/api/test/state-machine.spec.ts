import {
  incidentStateMachine,
  isValidIncidentTransition,
  validateReviewDecision,
} from '../src/common/contracts';

describe('Shared contracts', () => {
  it('enforces incident state machine transitions from packages/contracts', () => {
    expect(incidentStateMachine.initial).toBe('OPEN');
    expect(isValidIncidentTransition('OPEN', 'INVESTIGATING')).toBe(true);
    expect(isValidIncidentTransition('OPEN', 'DISMISSED')).toBe(true);
    expect(isValidIncidentTransition('OPEN', 'RESOLVED')).toBe(false);
    expect(isValidIncidentTransition('INVESTIGATING', 'REVIEW_REQUIRED')).toBe(
      true,
    );
    expect(isValidIncidentTransition('REVIEW_REQUIRED', 'MITIGATING')).toBe(
      true,
    );
    expect(isValidIncidentTransition('MITIGATING', 'RESOLVED')).toBe(true);
    expect(isValidIncidentTransition('RESOLVED', 'OPEN')).toBe(true);
    expect(isValidIncidentTransition('RESOLVED', 'MITIGATING')).toBe(false);
  });

  it('validates review decisions against review-decision.schema.json', () => {
    expect(
      validateReviewDecision({
        decision: 'accept',
        reason: 'Root cause verified in logs',
        expected_version: 2,
      }),
    ).toBe(true);

    expect(
      validateReviewDecision({
        decision: 'modify',
        reason: 'Adjusted summary',
        revised_summary: 'Updated root cause',
        expected_version: 2,
      }),
    ).toBe(true);

    // Rejects invalid decision
    expect(
      validateReviewDecision({
        decision: 'approve',
        reason: 'Valid reason',
        expected_version: 1,
      }),
    ).toBe(false);

    // Rejects additionalProperties
    expect(
      validateReviewDecision({
        decision: 'accept',
        reason: 'Valid reason',
        expected_version: 1,
        extra: 'not allowed',
      }),
    ).toBe(false);

    // Rejects too-short reason
    expect(
      validateReviewDecision({
        decision: 'reject',
        reason: 'no',
        expected_version: 1,
      }),
    ).toBe(false);
  });
});
