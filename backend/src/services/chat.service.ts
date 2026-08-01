import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { appConfig } from '../config/app.config';
import { ChatMessage } from '../dto/dto';
import { MessageType, PlayerAction, SystemMessageLevel } from '../enums/enums';
import { EventBus, SystemMessageEvent } from '../events/event-bus';
import { UserService } from './user.service';
import { WsHub } from '../websocket/ws-hub';
import { ChatCommand } from './command/chat-command';
import { formatMessage } from '../utils/message-formatter';
import { randomUUID } from 'crypto';

/**
 * 聊天服务，对应原 ChatService。
 */
@Injectable()
export class ChatService implements OnModuleInit {
  private readonly history: ChatMessage[] = [];
  private readonly commandMap = new Map<string, ChatCommand>();
  private readonly lastMessageTime = new Map<string, number>();

  constructor(
    private readonly userService: UserService,
    private readonly eventBus: EventBus,
    private readonly wsHub: WsHub,
    @Inject('CHAT_COMMANDS') commands: ChatCommand[],
  ) {
    for (const command of commands) {
      this.commandMap.set(command.getCommand(), command);
    }
  }

  onModuleInit(): void {
    this.eventBus.on<SystemMessageEvent>('systemMessage', (event) => this.onSystemEvent(event));
  }

  /** 检查是否允许发送消息（频率限制） */
  canUserSendMessage(userToken: string): boolean {
    const now = Date.now();
    const last = this.lastMessageTime.get(userToken) ?? 0;
    const minInterval = appConfig.chat.minIntervalMs;

    if (now - last < minInterval) {
      return false;
    }

    this.lastMessageTime.set(userToken, now);
    return true;
  }

  /** 检查消息长度 */
  isMessageLengthValid(content: string): boolean {
    return content != null && content.length <= appConfig.chat.maxMessageLength;
  }

  /**
   * 处理传入的消息（命令以 // 开头）
   * @returns true 如果消息被处理（不广播），false 如果应该继续广播
   */
  processIncomingMessage(sessionId: string, content: string): boolean {
    if (content.startsWith('//')) {
      const fullCmd = content.substring(2).trim();
      const parts = fullCmd.split(/\s+/, 2);
      const cmdKey = parts[0].toLowerCase();
      const args = parts.length > 1 ? parts[1] : '';

      const handler = this.commandMap.get(cmdKey);
      if (handler != null) {
        const user = this.userService.getUser(sessionId);
        if (user != null) {
          handler.execute(args, user);
        }
        return true; // 拦截消息
      }
      // 未知命令
    }
    return false; // 普通消息，继续处理
  }

  addMessage(message: ChatMessage): void {
    this.history.push(message);
    if (this.history.length > appConfig.chat.maxHistorySize) {
      this.history.shift();
    }
  }

  /**
   * 分页获取历史记录（从最新往旧推）
   * @param offset 跳过最近的多少条
   * @param limit 取多少条
   */
  getHistory(offset: number, limit: number): ChatMessage[] {
    // 倒序切片处理
    const snapshot = [...this.history];
    snapshot.reverse();

    if (offset >= snapshot.length) {
      return [];
    }

    const end = Math.min(offset + limit, snapshot.length);
    const page = snapshot.slice(offset, end);

    page.reverse();
    return page;
  }

  /** 获取全部聊天记录用于持久化 */
  getHistoryFull(): ChatMessage[] {
    return [...this.history];
  }

  /** 恢复聊天记录 */
  restore(loadedHistory: ChatMessage[] | null): void {
    this.history.length = 0;
    if (loadedHistory != null) {
      this.history.push(...loadedHistory);
    }
  }

  clearHistory(): void {
    this.history.length = 0;
  }

  clearHistoryAndNotify(): void {
    this.clearHistory();
    this.broadcastSystemMessage('聊天记录已由管理员清空');
  }

  private broadcastSystemMessage(content: string): void {
    const sysMsg: ChatMessage = {
      id: randomUUID(),
      userId: 'SYSTEM',
      userName: 'SYSTEM',
      content,
      timestamp: Date.now(),
      type: MessageType.SYSTEM,
    };
    this.addMessage(sysMsg);
    this.wsHub.publish('/topic/chat', sysMsg);
  }

  /**
   * 监听系统事件，自动生成系统消息（写入"系统聊天 Tab"）
   */
  private onSystemEvent(event: SystemMessageEvent): void {
    // 忽略错误提示（ERROR 通常只弹 Toast）
    if (event.level === SystemMessageLevel.ERROR) return;

    // 如果是 RESET 事件，清空历史
    if (event.action === PlayerAction.RESET) {
      this.clearHistory();
      // 依然发送一条"系统已重置"的消息作为新历史的开始
    }

    let userName = 'SYSTEM';
    if (event.userId !== 'SYSTEM') {
      userName = this.userService.getUserByToken(event.userId)?.name ?? 'Unknown';
    }

    const content = formatMessage(event, userName);
    let type: MessageType;
    if (event.action === PlayerAction.LIKE) {
      type = MessageType.LIKE;
    } else if (event.action === PlayerAction.PLAY_START) {
      type = MessageType.PLAY_START;
    } else {
      type = MessageType.SYSTEM;
    }

    // 系统级通知（userId="SYSTEM"）使用 SYSTEM 作为发送者；用户触发的通知保留真实身份
    const isSystemActor = event.userId === 'SYSTEM';
    const msgUserId = isSystemActor ? 'SYSTEM' : event.userId;
    const msgUserName = isSystemActor ? 'SYSTEM' : userName;

    const sysMsg: ChatMessage = {
      id: randomUUID(),
      userId: msgUserId,
      userName: msgUserName,
      content,
      timestamp: Date.now(),
      type,
    };

    // 1. 存入历史
    this.addMessage(sysMsg);

    // 2. 广播到聊天频道
    this.wsHub.publish('/topic/chat', sysMsg);
  }
}
