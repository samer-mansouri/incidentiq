import { onsetFrom } from '../src/investigation-tools/tool-queries';

const ALERT = 600_000;
/** One entry per 10 seconds; index 0 is 60 seconds before the alert. */
const buckets = (rows: Array<[requests: number, errors: number, p95: number]>) =>
  rows.map(([requests, errors, p95], i) => ({ at: ALERT - 60_000 + i * 10_000, requests, errors, p95 }));

describe('incident onset', () => {
  it('goes back to where the service became slow, not to the alert that confirmed it', () => {
    const rows = buckets([[20, 0, 5], [20, 0, 5], [20, 0, 6], [8, 0, 1400], [0, 0, 0], [8, 0, 1410], [8, 0, 1405], [8, 0, 1409], [8, 0, 1402]]);
    expect(onsetFrom(rows, ALERT)).toBe(ALERT - 30_000);
  });

  it('goes back to the first failing seconds', () => {
    const rows = buckets([[20, 0, 5], [20, 1, 5], [20, 0, 5], [20, 0, 5], [20, 9, 5], [20, 12, 5], [20, 20, 5], [20, 20, 5], [20, 20, 5]]);
    expect(onsetFrom(rows, ALERT)).toBe(ALERT - 20_000);
  });

  it('starts inside the alert window when the failure began there', () => {
    const rows = buckets([[20, 0, 5], [20, 0, 5], [20, 0, 5], [20, 0, 5], [20, 0, 5], [20, 0, 5], [20, 0, 5], [20, 12, 5], [20, 20, 5]]);
    expect(onsetFrom(rows, ALERT)).toBe(ALERT + 10_000);
  });

  it('sees no onset when nothing deviates, when there is no traffic, and when it was always like this', () => {
    expect(onsetFrom(buckets(Array(9).fill([20, 0, 5])), ALERT)).toBeNull();
    expect(onsetFrom([], ALERT)).toBeNull();
    expect(onsetFrom(buckets(Array(9).fill([20, 0, 900])), ALERT)).toBeNull();
  });

  it('does not join an earlier episode across a quiet period', () => {
    const rows = buckets([[20, 20, 5], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [20, 20, 5], [20, 20, 5], [20, 20, 5], [20, 20, 5]]);
    expect(onsetFrom(rows, ALERT)).toBe(ALERT - 10_000);
  });
});
