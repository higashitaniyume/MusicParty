import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { LiveStreamService } from '../services/stream/live-stream.service';
import { StreamTokenService } from '../services/stream/stream-token.service';
import { StreamClient } from '../services/stream/stream-client';
import { ExpressResponseStreamSink } from '../services/stream/stream-sink';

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

    // 显式设置 Content-Type：浏览器/VLC 会嗅探内容自动识别音频，
    // 但 VRC 等严格播放器依赖 audio/mpeg 头识别音频流，缺失会导致其直接拒绝播放（"无法加载音频"）。
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Connection', 'keep-alive');
    // 伪直播，不应该被缓存
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    // 根因：反向代理（nginx/openresty）默认 proxy_buffering on，
    // 会把 app 稳定送出的 ~16KB/s 音频缓冲成 64KB/4s 大块才转给客户端 → VRC 看到 4s 数据空洞
    // → 首连断开重试、~10s 顿卡。X-Accel-Buffering: no 是 nginx 官方标准头，令其对本响应
    // 逐块透传（不缓冲）。对无 nginx 的部署无害。
    res.setHeader('X-Accel-Buffering', 'no');

    const remoteAddr = this.getClientIp(req);

    // 每个连接一个独立 StreamClient（缓冲 + 泵循环），慢客户端只影响自己
    const client = new StreamClient(new ExpressResponseStreamSink(res), remoteAddr);

    // 先注册终态回调再 addListener：若泵循环因响应初始化竞态提前终止，
    // res 'close' 也能确保 removeListener 执行清理
    res.on('close', () => {
      this.liveStreamService.removeListener(client);
    });
    res.on('error', () => {
      this.liveStreamService.removeListener(client);
    });

    if (!this.liveStreamService.addListener(client)) {
      client.close();
      res.status(503).end();
      return;
    }

    // 注意：不调用 res.end()，保持连接打开，直到客户端断开
  }

  private getClientIp(request: Request): string | null {
    let ip = request.headers['x-forwarded-for'];
    if (typeof ip !== 'string' || ip === '' || ip.toLowerCase() === 'unknown') {
      ip = request.headers['x-real-ip'] as string | undefined;
    }
    if (typeof ip !== 'string' || ip === '' || ip.toLowerCase() === 'unknown') {
      ip = request.socket.remoteAddress ?? undefined;
    }
    // 处理多级代理情况，取第一个非 unknown 的 IP
    if (ip != null && ip.includes(',')) {
      ip = ip.split(',')[0].trim();
    }
    return ip ?? null;
  }
}
