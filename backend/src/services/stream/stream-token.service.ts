import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';

interface TokenInfo {
  token: string;
  userId: string;
  creationTime: number;
  lastAccessTime: number;
}

/**
 * 直播流 Token 管理，对应原 StreamTokenService。
 */
@Injectable()
export class StreamTokenService {
  private static readonly EXPIRE_MS = 24 * 60 * 60 * 1000; // 24 小时绝对过期
  private static readonly IDLE_EXPIRE_MS = 4 * 60 * 60 * 1000; // 4 小时闲置过期

  private readonly tokens = new Map<string, TokenInfo>();

  constructor() {
    setInterval(() => this.cleanup(), 3600000); // 每小时清理一次
  }

  generateToken(userId: string): string {
    // 先清理该用户旧的 Token（单用户单 Token）
    for (const [token, info] of this.tokens) {
      if (info.userId === userId) {
        this.tokens.delete(token);
      }
    }

    const token = randomUUID().replace(/-/g, '');
    const now = Date.now();
    this.tokens.set(token, { token, userId, creationTime: now, lastAccessTime: now });
    return token;
  }

  validateToken(token: string | null): boolean {
    if (token == null || !this.tokens.has(token)) {
      return false;
    }

    const info = this.tokens.get(token)!;
    const now = Date.now();

    // 检查绝对过期
    if (now - info.creationTime > StreamTokenService.EXPIRE_MS) {
      this.tokens.delete(token);
      return false;
    }

    // 检查闲置过期
    if (now - info.lastAccessTime > StreamTokenService.IDLE_EXPIRE_MS) {
      this.tokens.delete(token);
      return false;
    }

    // 更新最后访问时间
    info.lastAccessTime = now;
    return true;
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [token, info] of this.tokens) {
      if (
        now - info.creationTime > StreamTokenService.EXPIRE_MS ||
        now - info.lastAccessTime > StreamTokenService.IDLE_EXPIRE_MS
      ) {
        this.tokens.delete(token);
      }
    }
  }
}
