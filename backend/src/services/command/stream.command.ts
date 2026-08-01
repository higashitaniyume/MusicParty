import { Injectable } from '@nestjs/common';
import { appConfig } from '../../config/app.config';
import { ChatMessage, User } from '../../dto/dto';
import { MessageType } from '../../enums/enums';
import { LiveStreamService } from '../stream/live-stream.service';
import { StreamTokenService } from '../stream/stream-token.service';
import { WsHub } from '../../websocket/ws-hub';
import { ChatCommand } from './chat-command';
import { randomUUID } from 'crypto';

/**
 * //stream 命令：生成个人直播流链接，对应原 StreamCommand。
 */
@Injectable()
export class StreamCommand implements ChatCommand {
  constructor(
    private readonly tokenService: StreamTokenService,
    private readonly liveStreamService: LiveStreamService,
    private readonly wsHub: WsHub,
  ) {}

  getCommand(): string {
    return 'stream';
  }

  execute(args: string, user: User): void {
    if (user.sessionId == null) return;

    if (!this.liveStreamService.isEnabled()) {
      this.sendPrivateSystemMessage(user, '当前直播流服务未开启。请联系管理员启用。');
      return;
    }

    const token = this.tokenService.generateToken(user.token);

    let base = appConfig.baseUrl;
    if (base == null || base === '') {
      base = '';
    } else if (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }

    const link = `${base}/radio/stream?key=${token}`;

    const msg = `直播流链接已生成（24小时有效，4小时闲置失效）： ${link}`;
    this.sendPrivateSystemMessage(user, msg);
  }

  private sendPrivateSystemMessage(user: User, content: string): void {
    const message: ChatMessage = {
      id: randomUUID(),
      userId: 'SYSTEM',
      userName: 'SYSTEM',
      content,
      timestamp: Date.now(),
      type: MessageType.SYSTEM,
    };

    this.wsHub.sendToUser(user.sessionId!, '/queue/chat/private', message);
  }
}
