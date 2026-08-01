import { Injectable } from '@nestjs/common';
import { appConfig } from '../config/app.config';

interface FailedAttempt {
  count: number;
  firstAttemptTime: number;
  blockedUntil: number | null;
}

/**
 * 房间密码 / 管理员验证，对应原 AuthController + WebSocketAuthInterceptor 的公共逻辑。
 * roomPassword 语义：
 *   null   -> 未初始化（需要 Setup）
 *   ""     -> 已初始化，但不需要密码
 *   "xxx"  -> 已初始化，且有密码
 */
@Injectable()
export class AuthService {
  private roomPassword: string | null = null;
  private readonly adminPassword = appConfig.adminPassword;
  private readonly authConfig = appConfig.auth;
  private readonly ipAttempts = new Map<string, FailedAttempt>();

  getStatus(): { isSetup: boolean; hasProtection: boolean } {
    const current = this.roomPassword;
    const isSetup = current != null;
    const hasProtection = isSetup && current !== '';
    return { isSetup, hasProtection };
  }

  /** 只有当前未设置密码时才允许 */
  setupPassword(password: string | null): boolean {
    if (this.roomPassword != null) return false; // 已设置过，禁止再次设置
    this.roomPassword = password ?? '';
    return true;
  }

  verifyPassword(ip: string, password: string): { valid: boolean; status: number; message?: string } {
    if (this.authConfig.rateLimitEnabled && this.isBlocked(ip)) {
      return { valid: false, status: 429, message: '尝试次数过多，请稍后再试' };
    }

    const currentPassword = this.roomPassword;

    // 1. 如果还没初始化，理论上应该去 setup，但暂时允许通过
    if (currentPassword == null) {
      return { valid: true, status: 200 };
    }
    // 2. 如果是无密码模式（空字符串），直接通过
    if (currentPassword === '') {
      return { valid: true, status: 200 };
    }
    // 3. 如果输入的是管理员密码，直接通过（万能钥匙）
    if (this.adminPassword != null && this.adminPassword === password) {
      this.clearAttempts(ip);
      return { valid: true, status: 200 };
    }
    // 4. 比对密码
    if (currentPassword === password) {
      this.clearAttempts(ip);
      return { valid: true, status: 200 };
    }
    this.recordFailure(ip);
    return { valid: false, status: 401 };
  }

  /** WebSocket CONNECT 校验（对应 WebSocketAuthInterceptor） */
  isPasswordValid(input: string | null): boolean {
    const currentRoomPass = this.getRawPassword();
    if (currentRoomPass == null || currentRoomPass === '') return true;
    if (this.adminPassword != null && this.adminPassword === input) return true;
    return currentRoomPass === input;
  }

  forceSetPassword(newPassword: string | null): void {
    this.roomPassword = newPassword == null ? '' : newPassword;
  }

  resetRoomPassword(): void {
    this.roomPassword = null;
  }

  getRawPassword(): string | null {
    return this.roomPassword;
  }

  private recordFailure(ip: string): void {
    if (!this.authConfig.rateLimitEnabled) return;
    const now = Date.now();
    let attempt = this.ipAttempts.get(ip);
    if (attempt == null) {
      attempt = { count: 1, firstAttemptTime: now, blockedUntil: null };
      this.ipAttempts.set(ip, attempt);
      return;
    }
    if (now > attempt.firstAttemptTime + this.authConfig.windowSeconds * 1000) {
      attempt = { count: 1, firstAttemptTime: now, blockedUntil: null };
      this.ipAttempts.set(ip, attempt);
      return;
    }
    attempt.count++;
    if (attempt.count >= this.authConfig.maxAttempts) {
      attempt.blockedUntil = now + this.authConfig.blockDurationSeconds * 1000;
    }
  }

  private clearAttempts(ip: string): void {
    this.ipAttempts.delete(ip);
  }

  private isBlocked(ip: string): boolean {
    const attempt = this.ipAttempts.get(ip);
    if (attempt == null) return false;
    if (attempt.blockedUntil != null) {
      if (Date.now() < attempt.blockedUntil) {
        return true;
      } else {
        this.ipAttempts.delete(ip);
        return false;
      }
    }
    return false;
  }
}
