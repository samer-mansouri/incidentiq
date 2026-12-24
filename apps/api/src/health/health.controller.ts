import { Controller, Get, HttpStatus } from '@nestjs/common';
import { ApiException } from '../common/api-exception';
import { DatabaseService } from '../database/database.service';

@Controller()
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  @Get('health')
  getHealth(): { status: string; service: string } {
    return { status: 'ok', service: 'platform-api' };
  }

  @Get('api/v1/health')
  getApiHealth(): { status: string; service: string } {
    return { status: 'ok', service: 'platform-api' };
  }

  @Get('ready')
  async getReady(): Promise<{ status: string; database: string }> {
    const ok = await this.db.ping();
    if (!ok) {
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'DATABASE_UNAVAILABLE',
        'Platform database is not reachable',
      );
    }
    return { status: 'ok', database: 'connected' };
  }
}
