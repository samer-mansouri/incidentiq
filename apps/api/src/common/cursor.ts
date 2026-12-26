export interface CursorPayload {
  ts: string;
  id: string;
  /** Sort key of the last row when a list is not ordered by time. */
  k?: number;
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Partial<CursorPayload>;
    if (
      typeof parsed.ts === 'string' &&
      parsed.ts.length > 0 &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      const date = new Date(parsed.ts);
      if (Number.isNaN(date.getTime())) return null;
      return {
        ts: parsed.ts,
        id: parsed.id,
        ...(typeof parsed.k === 'number' ? { k: parsed.k } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}
