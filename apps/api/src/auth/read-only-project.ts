import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import type { DatabaseService } from '../database/database.service';

/** Recorded results stay as they were stored: a project marked read only accepts no change, whatever the role. */
export async function assertWritable(db: DatabaseService, method: string | undefined, projectId: string): Promise<void> {
  if (!method || method === 'GET' || method === 'HEAD') return;
  const res = await db.query(`SELECT 1 FROM platform.projects WHERE id = $1 AND settings->>'read_only' = 'true'`, [projectId]);
  if (res.rows.length > 0) {
    throw new ApiException(HttpStatus.FORBIDDEN, 'READ_ONLY_PROJECT', 'This project holds recorded results and cannot be changed');
  }
}
