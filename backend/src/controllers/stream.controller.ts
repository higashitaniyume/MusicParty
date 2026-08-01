import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { LiveStreamService } from '../services/stream/live-stream.service';
import { StreamTokenService } from '../services/stream/stream-token.service';

/**
 * 直播音频流端点，对应原 StreamController。
 * 伪直播：FFmpeg 转码后的 MP3 数据直接分发给所有连接的 HTTP 客户端。
 */
@Controller('radio')
export class StreamController {
  constructor(
    private readonly liveStreamService: LiveStreamService,
    private readonly streamTokenService: StreamTokenService,
  ) {}

  @Get('stream')
  streamAudio(@Req() req: Request, @Res() res: Response, @Query('key') key?: string): void {
    if (!this.liveStreamService.isEnabled()) {
      res.status(503).end();
      return;
    }

    if (!this.streamTokenService.validateToken(key ?? null)) {
      res.status(403).end();
      return;
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Connection', 'keep-alive');
    // 这是一个伪直播，不应该被缓存
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const remoteAddr = this.getClientIp(req);
    this.liveStreamService.addListener(res, remoteAddr);

    res.on('close', () => {
      this.liveStreamService.removeListener(res, remoteAddr);
    });

    // 注意：不调用 res.end()，保持连接打开，直到客户端断开
  }

  private getClientIp(request: Request): string {
    let ip = request.headers['x-forwarded-for'];
    if (typeof ip !== 'string' || ip === '' || ip.toLowerCase() === 'unknown') {
      ip = request.headers['x-real-ip'] as string | undefined;
    }
    if (typeof ip !== 'string' || ip === '' || ip.toLowerCase() === 'unknown') {
      ip = request.socket.remoteAddress ?? 'unknown';
    }
    // 处理多级代理情况，取第一个非 unknown 的 IP
    if (ip != null && ip.includes(',')) {
      ip = ip.split(',')[0].trim();
    }
    return ip ?? 'unknown';
  }
}
