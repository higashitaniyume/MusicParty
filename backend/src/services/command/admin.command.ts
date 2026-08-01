import { Injectable } from '@nestjs/common';
import { User } from '../../dto/dto';
import { PlayerAction } from '../../enums/enums';
import { WsHub } from '../../websocket/ws-hub';
import { ChatCommand } from './chat-command';

/**
 * //admin 命令：向本人推送打开管理员面板的事件，对应原 AdminCommand。
 */
@Injectable()
export class AdminCommand implements ChatCommand {
  constructor(private readonly wsHub: WsHub) {}

  getCommand(): string {
    return 'admin';
  }

  execute(args: string, user: User): void {
    if (user.sessionId == null) return;

    const event = {
      type: 'INFO',
      action: PlayerAction.ADMIN_TRIGGER,
      userId: user.token,
      message: 'OPEN_ADMIN_MODAL',
      payload: null,
    };

    this.wsHub.sendToUser(user.sessionId, '/queue/events', event);
  }
}
