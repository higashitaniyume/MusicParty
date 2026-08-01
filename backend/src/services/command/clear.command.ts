import { Injectable } from '@nestjs/common';
import { User } from '../../dto/dto';
import { PlayerAction, SystemMessageLevel } from '../../enums/enums';
import { EventBus, SystemMessageEvent } from '../../events/event-bus';
import { MusicQueueManager } from '../music-queue-manager.service';
import { MusicPlayerService } from '../music-player.service';
import { ChatCommand } from './chat-command';

/**
 * //clear 命令：清空自己点播的所有歌曲，对应原 ClearCommand。
 */
@Injectable()
export class ClearCommand implements ChatCommand {
  constructor(
    private readonly queueManager: MusicQueueManager,
    private readonly musicPlayerService: MusicPlayerService,
    private readonly eventBus: EventBus,
  ) {}

  getCommand(): string {
    return 'clear';
  }

  execute(args: string, user: User): void {
    const count = this.queueManager.removeByUser(user.token);

    if (count > 0) {
      // 发送系统通知（聊天栏）
      this.eventBus.publish(
        'systemMessage',
        new SystemMessageEvent(
          SystemMessageLevel.INFO,
          PlayerAction.SYSTEM_MESSAGE,
          user.token,
          `清空了自己点的 ${count} 首歌`,
        ),
      );

      // 广播队列更新
      this.musicPlayerService.broadcastQueueUpdate();
    }
    // 如果没歌，不产生任何动作
  }
}
