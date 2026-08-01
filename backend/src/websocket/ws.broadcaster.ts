import { Injectable, OnModuleInit } from '@nestjs/common';
import { PlayerEvent } from '../dto/dto';
import { PlayerAction } from '../enums/enums';
import {
  EventBus,
  PlayerStateEvent,
  QueueUpdateEvent,
  SystemMessageEvent,
} from '../events/event-bus';
import { UserService } from '../services/user.service';
import { WsHub } from './ws-hub';
import { formatMessage } from '../utils/message-formatter';

/**
 * 事件 -> WebSocket 广播，对应原 WebSocketBroadcaster。
 */
@Injectable()
export class WsBroadcaster implements OnModuleInit {
  constructor(
    private readonly eventBus: EventBus,
    private readonly wsHub: WsHub,
    private readonly userService: UserService,
  ) {}

  onModuleInit(): void {
    // 监听播放器完整状态变更事件
    this.eventBus.on<PlayerStateEvent>('playerState', (event) => {
      this.wsHub.publish('/topic/player/state', event.state);
    });

    // 监听队列更新事件
    this.eventBus.on<QueueUpdateEvent>('queueUpdate', (event) => {
      this.wsHub.publish('/topic/player/queue', event.queue);
    });

    // 监听系统消息事件（用于 Toast 通知等）
    this.eventBus.on<SystemMessageEvent>('systemMessage', (event) => this.onSystemMessage(event));
  }

  private onSystemMessage(event: SystemMessageEvent): void {
    // 将内部的 SystemMessageEvent 转换为对外的 PlayerEvent DTO
    let actionCode = event.action != null ? event.action : '';
    let type: string = event.level;

    let userName = 'SYSTEM';
    if (event.userId !== 'SYSTEM') {
      userName = this.userService.getUserByToken(event.userId)?.name ?? 'Unknown';
    }

    const formattedMessage = formatMessage(event, userName);

    // 特殊处理密码修改的广播：标记为 PASSWORD_CHANGED 以便前端强制重新验证
    if (event.action === PlayerAction.SYSTEM_MESSAGE && event.payload != null && event.payload.startsWith('房间密码')) {
      actionCode = 'PASSWORD_CHANGED';
      type = 'ERROR';
    }

    const playerEvent: PlayerEvent = {
      type,
      action: actionCode,
      userId: event.userId,
      message: formattedMessage,
      payload: event.payload,
    };
    this.wsHub.publish('/topic/player/events', playerEvent);
  }
}
