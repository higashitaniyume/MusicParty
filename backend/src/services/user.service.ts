import { Injectable } from '@nestjs/common';
import { User, UserSummary } from '../dto/dto';
import { EventBus, SystemMessageEvent, UserCountChangeEvent } from '../events/event-bus';
import { PlayerAction, SystemMessageLevel } from '../enums/enums';
import { randomUUID } from 'crypto';

/**
 * 用户会话管理，对应原 UserService。
 */
@Injectable()
export class UserService {
  /** 主存储：Token -> User */
  private readonly usersByToken = new Map<string, User>();
  /** 辅助索引：SessionId -> Token */
  private readonly sessionToToken = new Map<string, string>();

  /** 断连抖动延迟判定（10 秒） */
  private readonly pendingLeaveEvents = new Map<string, NodeJS.Timeout>();

  private static readonly USER_EXPIRATION_MS = 1 * 60 * 60 * 1000;
  private static readonly LEAVE_DELAY_MS = 10 * 1000;

  constructor(private readonly eventBus: EventBus) {
    setInterval(() => this.cleanupExpiredUsers(), 3600000); // 每小时清理一次
  }

  handleConnect(sessionId: string, tokenFront: string | null, nameFront: string | null): User {
    let user: User;

    // 1. 尝试找回老用户
    if (tokenFront && this.usersByToken.has(tokenFront)) {
      user = this.usersByToken.get(tokenFront)!;

      // 检查是否有待执行的“离开”任务，如果有，说明是快速重连，直接取消
      const pendingLeave = this.pendingLeaveEvents.get(user.token);
      if (pendingLeave != null) {
        clearTimeout(pendingLeave);
        this.pendingLeaveEvents.delete(user.token);
      } else {
        // 如果没有待执行任务，且用户之前是离线状态，且不是游客，则发布加入日志
        if (user.sessionId == null && !user.isGuest) {
          this.eventBus.publish('systemMessage', new SystemMessageEvent(
            SystemMessageLevel.INFO, PlayerAction.USER_JOIN, user.token, null,
          ));
        }
      }

      if (user.sessionId != null) {
        this.sessionToToken.delete(user.sessionId);
      }
      user.sessionId = sessionId;
    }
    // 2. 新用户注册
    else {
      const newToken = tokenFront || randomUUID();
      let initialName = nameFront || '游客';
      initialName = this.deduplicateName(initialName);

      user = new User(newToken, sessionId, initialName);
      this.usersByToken.set(newToken, user);
      // 注意：新注册的游客不发加入日志，只有改名后才发
    }

    user.lastActiveTime = Date.now();
    this.sessionToToken.set(sessionId, user.token);
    this.eventBus.publish('userCountChange', new UserCountChangeEvent(this.getOnlineUserSummaries().length));
    return user;
  }

  disconnectUser(sessionId: string): User | null {
    const token = this.sessionToToken.get(sessionId);
    if (token == null) return null;
    this.sessionToToken.delete(sessionId);

    const user = this.usersByToken.get(token);
    if (user != null) {
      // 多标签页支持：只有当断开的 Session ID 等于用户当前的主 Session ID 时，才认为用户真的掉线了
      if (sessionId === user.sessionId) {
        user.sessionId = null; // 标记离线
        user.lastActiveTime = Date.now();

        // 延迟发送离开日志
        if (!user.isGuest) {
          const userToken = user.token;
          const timer = setTimeout(() => {
            this.pendingLeaveEvents.delete(userToken);
            this.eventBus.publish('systemMessage', new SystemMessageEvent(
              SystemMessageLevel.INFO, PlayerAction.USER_LEAVE, userToken, null,
            ));
          }, UserService.LEAVE_DELAY_MS);
          this.pendingLeaveEvents.set(userToken, timer);
        }

        this.eventBus.publish('userCountChange', new UserCountChangeEvent(this.getOnlineUserSummaries().length));
        return user;
      }
    }
    return null;
  }

  getUserBySession(sessionId: string): User | null {
    const token = this.sessionToToken.get(sessionId);
    if (token == null) return null;
    return this.usersByToken.get(token) ?? null;
  }

  getUser(sessionId: string): User | null {
    return this.getUserBySession(sessionId);
  }

  /** 改名逻辑：查重 + 保留字限制 */
  renameUser(sessionId: string, newName: string): boolean {
    const user = this.getUserBySession(sessionId);
    if (user == null) return false;

    const rawName = newName.trim();
    const finalName = rawName.length > 20 ? rawName.substring(0, 20) : rawName;

    if (finalName === '') return false;

    // 禁止伪装成 游客
    if (finalName.toLowerCase().startsWith('guest') || finalName.startsWith('游客')) {
      return false;
    }

    // 检查是否重名（排除自己）
    const exists = [...this.usersByToken.values()].some(
      (u) => u.name.toLowerCase() === finalName.toLowerCase() && u.token !== user.token,
    );
    if (exists) return false;

    const oldName = user.name;
    const wasGuest = user.isGuest;

    user.name = finalName;
    user.isGuest = false; // 改名成功，移除游客身份

    // 1. 如果是从游客变成正式用户 -> 发布加入事件
    if (wasGuest) {
      this.eventBus.publish('systemMessage', new SystemMessageEvent(
        SystemMessageLevel.INFO, PlayerAction.USER_JOIN, user.token, null,
      ));
    }
    // 2. 如果是正式用户改名 -> 发布系统通知
    else if (oldName !== finalName) {
      const renameMsg = `${oldName} 已更名为 ${finalName}`;
      this.eventBus.publish('systemMessage', new SystemMessageEvent(
        SystemMessageLevel.INFO, null, 'SYSTEM', renameMsg,
      ));
    }
    return true;
  }

  private deduplicateName(name: string): string {
    let finalName = name;
    let counter = 1;
    while (this.isNameTaken(finalName)) {
      finalName = `${name}_${counter++}`;
    }
    return finalName;
  }

  private isNameTaken(name: string): boolean {
    return [...this.usersByToken.values()].some((u) => u.name.toLowerCase() === name.toLowerCase());
  }

  bindAccount(sessionId: string, platform: string, accountId: string): boolean {
    const user = this.getUserBySession(sessionId);
    if (user == null) return false;
    user.bindings[platform] = accountId;
    return true;
  }

  getOnlineUserSummaries(): UserSummary[] {
    return [...this.usersByToken.values()]
      .filter((u) => u.sessionId != null)
      .map((user) => new UserSummaryWrapper(user).toSummary());
  }

  /**
   * 获取最近活跃的用户 Token（包括当前在线和正在等待断连确认的用户）
   */
  getRecentlyActiveUserTokens(): Set<string> {
    const tokens = new Set<string>();
    for (const user of this.usersByToken.values()) {
      if (user.sessionId != null || this.pendingLeaveEvents.has(user.token)) {
        tokens.add(user.token);
      }
    }
    return tokens;
  }

  private cleanupExpiredUsers(): void {
    const now = Date.now();
    for (const [token, user] of this.usersByToken) {
      const isOffline = user.sessionId == null;
      const isExpired = now - user.lastActiveTime > UserService.USER_EXPIRATION_MS;
      if (isOffline && isExpired) {
        this.usersByToken.delete(token);
        const pending = this.pendingLeaveEvents.get(token);
        if (pending != null) {
          clearTimeout(pending);
          this.pendingLeaveEvents.delete(token);
        }
      }
    }
  }

  getUserByToken(token: string): User | null {
    return this.usersByToken.get(token) ?? null;
  }
}

/** 辅助：User -> UserSummary 转换 */
class UserSummaryWrapper {
  constructor(private readonly user: User) {}
  toSummary(): UserSummary {
    return {
      token: this.user.token,
      sessionId: this.user.sessionId ?? '',
      name: this.user.name,
      isGuest: this.user.isGuest,
    };
  }
}
