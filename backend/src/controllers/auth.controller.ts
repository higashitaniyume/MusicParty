import { Body, Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Post } from '@nestjs/common';
import { AuthService } from '../services/auth.service';

/**
 * 房间密码鉴权，对应原 AuthController。
 */
@Controller('api/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('status')
  getStatus(): { isSetup: boolean; hasProtection: boolean } {
    return this.authService.getStatus();
  }

  /** 设置密码（只有当前未设置密码时才允许），允许空字符串代表无密码 */
  @HttpCode(200)
  @Post('setup')
  setupPassword(@Body() body: { password?: string }) {
    const ok = this.authService.setupPassword(body.password ?? '');
    if (!ok) {
      throw new HttpException('Password already set', HttpStatus.FORBIDDEN);
    }
    return { message: 'Password set successfully' };
  }

  /** 验证密码（带 IP 限流） */
  @HttpCode(200)
  @Post('verify')
  verifyPassword(
    @Body() body: { password?: string },
    @Headers('x-forwarded-for') xf?: string,
    @Headers('x-real-ip') realIp?: string,
  ) {
    const clientIp = this.getClientIp(xf, realIp);
    const result = this.authService.verifyPassword(clientIp, body.password ?? '');

    if (result.status === 429) {
      throw new HttpException({ valid: false, message: '尝试次数过多，请稍后再试' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (result.valid) {
      return { valid: true };
    }
    throw new HttpException({ valid: false }, HttpStatus.UNAUTHORIZED);
  }

  private getClientIp(xfHeader?: string, realIp?: string): string {
    if (xfHeader != null) {
      return xfHeader.split(',')[0].trim();
    }
    return realIp ?? 'unknown';
  }
}
