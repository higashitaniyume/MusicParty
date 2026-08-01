import { EventEmitter } from 'events';
import { Injectable } from '@nestjs/common';
import { MusicQueueItem, PlayerState } from '../dto/dto';
import { PlayerAction, SystemMessageLevel } from '../enums/enums';

/**
 * 事件总线：对应 Spring 的 ApplicationEventPublisher。
 * 服务发布事件，广播器订阅并推送 WebSocket。
 */
export type EventType =
  | 'playerState'
  | 'queueUpdate'
  | 'systemMessage'
  | 'userCountChange'
  | 'downloadStatus'
  | 'streamStatus';

export class SystemMessageEvent {
  constructor(
    public readonly level: SystemMessageLevel,
    public readonly action: PlayerAction | null,
    public readonly userId: string, // 触发者的 Token，可为 "SYSTEM"
    public readonly payload: string | null,
  ) {}
}

export class PlayerStateEvent {
  constructor(public readonly state: PlayerState) {}
}

export class QueueUpdateEvent {
  constructor(public readonly queue: MusicQueueItem[]) {}
}

export class DownloadStatusEvent {
  constructor(public readonly musicId: string) {}
}

export class UserCountChangeEvent {
  constructor(public readonly onlineUserCount: number) {}
}

export class StreamStatusEvent {
  constructor(
    public readonly hasListeners: boolean,
    public readonly listenerCount: number,
  ) {}
}

export type AnyEvent =
  | SystemMessageEvent
  | PlayerStateEvent
  | QueueUpdateEvent
  | DownloadStatusEvent
  | UserCountChangeEvent
  | StreamStatusEvent;

@Injectable()
export class EventBus {
  private readonly emitter = new EventEmitter();

  publish(type: EventType, event: AnyEvent): void {
    this.emitter.emit(type, event);
  }

  on<T extends AnyEvent>(type: EventType, handler: (event: T) => void): () => void {
    this.emitter.on(type, handler);
    return () => this.emitter.off(type, handler);
  }
}
