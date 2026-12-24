import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { ApiException } from './api-exception';
import type { RequestWithCorrelation } from './correlation.middleware';

interface ApiErrorPayload {
  code: string;
  message: string;
  correlation_id: string;
  details?: Record<string, unknown>;
}

const STATUS_TO_CODE: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  503: 'SERVICE_UNAVAILABLE',
};

@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<RequestWithCorrelation>();
    const correlationId = req.correlationId ?? randomUUID();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    let details: Record<string, unknown> | undefined;

    if (exception instanceof ApiException) {
      status = exception.getStatus();
      code = exception.code;
      const body = exception.getResponse() as {
        message?: string;
        details?: Record<string, unknown>;
      };
      message = body.message ?? exception.message;
      details = body.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = STATUS_TO_CODE[status] ?? `HTTP_${status}`;
      const resp = exception.getResponse();
      if (typeof resp === 'string') {
        message = resp;
      } else if (typeof resp === 'object' && resp !== null) {
        const obj = resp as Record<string, unknown>;
        if (typeof obj.code === 'string' && obj.code.length > 0) {
          code = obj.code;
        }
        if (Array.isArray(obj.message)) {
          message = obj.message.join('; ');
        } else if (typeof obj.message === 'string' && obj.message.length > 0) {
          message = obj.message;
        } else {
          message = exception.message;
        }
        if (
          typeof obj.details === 'object' &&
          obj.details !== null &&
          !Array.isArray(obj.details)
        ) {
          details = obj.details as Record<string, unknown>;
        }
      }
    } else if (exception instanceof Error) {
      message = 'Internal server error';
    }

    const payload: ApiErrorPayload = {
      code: code || 'INTERNAL_ERROR',
      message: message || 'Error',
      correlation_id: correlationId,
    };
    if (details && Object.keys(details).length > 0) {
      payload.details = details;
    }

    res.setHeader('x-correlation-id', correlationId);
    res.status(status).json(payload);
  }
}
