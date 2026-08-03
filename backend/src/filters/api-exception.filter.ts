import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { Response } from 'express';
import { ApiRequestException } from '../exceptions/api-request.exception';
import { HttpError } from '../utils/http';

/**
 * 全局异常过滤器，对应原 GlobalExceptionHandler。
 * - ApiRequestException / HttpError（外部 API 相关） -> 502 {message, status}
 * - HttpException -> 保留 Nest 原始状态码与响应体（如 401/403/404）
 * - 其他异常 -> 500 {message, error, status}（并打印日志，便于排查）
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    // 如果响应已开始发送（如流式响应中途断开），不再处理
    if (response.headersSent) {
      return;
    }

    if (exception instanceof ApiRequestException || exception instanceof HttpError) {
      response.status(502).json({
        message: exception.message,
        status: 502,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'string') {
        response.status(status).json({ statusCode: status, message: res });
      } else {
        response.status(status).json(res);
      }
      return;
    }

    // 保留原始异常日志：绝不掩盖真实根因（对应 GlobalExceptionHandler 的 log.error）
    console.error('[EXCEPTION] Unhandled error:', exception instanceof Error ? exception.stack : exception);

    response.status(500).json({
      message: 'An unexpected internal server error occurred.',
      error: exception instanceof Error ? exception.constructor.name : 'Error',
      status: 500,
    });
  }
}
