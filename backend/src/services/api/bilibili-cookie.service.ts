import { Injectable } from '@nestjs/common';
import { createHmac } from 'crypto';
import { appConfig } from '../../config/app.config';
import { httpGet } from '../../utils/http';

export interface WbiKeys {
  imgKey: string;
  subKey: string;
}

/**
 * B站反风控凭据服务，对应原 BilibiliCookieService。
 *
 * 集中维护请求所需的 Cookie，依据 bilibili-API-collect 文档：
 * - 搜索等接口要求 Cookie 中含 buvid3 设备指纹，否则会返回 -412 搜索被拦截；
 * - bili_ticket 非必需，但存在可显著降低风控概率；
 * - bili_ticket 响应的 nav 字段即为最新 WBI img_key/sub_key，可顺带收割，避免单独请求 nav 接口。
 *
 * 所有对外请求应通过 getCookieHeader() 取得完整 Cookie 头。
 * 完整 Cookie 由 BILIBILI_COOKIE 配置提供（可选，不填仅 B站源不可用，不影响其他源）。
 * 运行期会定期刷新其中的 bili_ticket（3 天过期）并从响应收割最新 WBI key。
 */
@Injectable()
export class BilibiliCookieService {
  /** 完整 Cookie 串（来自 BILIBILI_COOKIE 配置，可选），含 buvid3/SESSDATA/bili_jct/_uuid 等。 */
  private fullCookie: string | null = null;

  // ---- 设备指纹 buvid3 / buvid4 / b_nut ----
  private static readonly FINGERPRINT_RETRY_MIN_MS = 30_000;
  private buvid3: string | null = null;
  private buvid4: string | null = null;
  private bNut: string | null = null;
  private fingerprintReady = false;
  private lastFingerprintAttempt = 0;
  private fingerprintInit: Promise<void> | null = null;

  // ---- bili_ticket（有效期 3 天，每 2 天刷新） ----
  private static readonly TICKET_SECRET = 'XgwSnGZ1p';
  private static readonly TICKET_REFRESH_MS = 2 * 24 * 3600 * 1000;
  private static readonly TICKET_RETRY_MIN_MS = 60_000;
  private biliTicket: string | null = null;
  private ticketFetchTime = 0;
  private lastTicketAttempt = 0;
  private ticketInit: Promise<void> | null = null;

  // ---- 从 bili_ticket 响应收割的 WBI key（文档称每日更替） ----
  private static readonly WBI_KEY_VALIDITY_MS = 24 * 3600 * 1000;
  private imgKey: string | null = null;
  private subKey: string | null = null;
  private wbiKeyTime = 0;

  constructor() {
    const full = appConfig.bilibili.cookie;
    if (full != null && full !== '') {
      this.fullCookie = full;
      this.parseFullCookie(full);
    }
  }

  /** 从完整 Cookie 中提取关键字段，使 getBuvid3 / getCookieHeader 等直接可用，无需再走 spi 合成。 */
  private parseFullCookie(cookie: string): void {
    for (const part of cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.substring(0, eq).trim();
      const value = part.substring(eq + 1).trim();
      switch (name) {
        case 'buvid3':
          this.buvid3 = value;
          break;
        case 'buvid4':
          this.buvid4 = value;
          break;
        case 'b_nut':
          this.bNut = value;
          break;
        case 'bili_ticket':
          this.biliTicket = value;
          this.ticketFetchTime = Date.now();
          break;
        default:
          break;
      }
    }
    this.fingerprintReady = this.buvid3 != null && this.buvid3 !== '';
  }

  /**
   * 管理员热更新完整 Cookie（AdminController 调用）。
   */
  updateCookie(newCookie: string): void {
    this.fullCookie = null;
    this.buvid3 = null;
    this.buvid4 = null;
    this.bNut = null;
    this.biliTicket = null;
    this.fingerprintReady = false;
    if (newCookie != null && newCookie !== '') {
      this.fullCookie = newCookie;
      this.parseFullCookie(newCookie);
    }
    console.log('[BILIBILI] Bilibili Cookie Service cookie updated.');
  }

  hasCookie(): boolean {
    return this.fullCookie != null && this.fullCookie !== '';
  }

  /**
   * 完整 Cookie 头，确保设备指纹与 bili_ticket 已初始化（惰性 + 并发去重）。
   */
  async getCookieHeader(): Promise<string> {
    await this.ensureFingerprint();
    await this.ensureTicket();
    return this.buildCookie();
  }

  /** 若最近从 bili_ticket 响应中收割到新鲜 WBI key，则返回之；否则为 null。 */
  getFreshWbiKeys(): WbiKeys | null {
    if (
      this.imgKey != null &&
      this.subKey != null &&
      Date.now() - this.wbiKeyTime < BilibiliCookieService.WBI_KEY_VALIDITY_MS
    ) {
      return { imgKey: this.imgKey, subKey: this.subKey };
    }
    return null;
  }

  /** 清除从 bili_ticket 收割的 WBI key，用于 WBI 签名失败时强制回退到 nav 重新获取。 */
  invalidateWbiKeys(): void {
    this.imgKey = null;
    this.subKey = null;
    this.wbiKeyTime = 0;
    console.log('[BILIBILI] harvested WBI keys invalidated.');
  }

  getBuvid3(): string | null {
    return this.buvid3;
  }

  // ==================== 设备指纹 ====================

  private async ensureFingerprint(): Promise<void> {
    if (this.fingerprintReady) return;
    // 并发去重：共享同一个 in-flight promise
    if (this.fingerprintInit != null) {
      return this.fingerprintInit;
    }
    const now = Date.now();
    if (now - this.lastFingerprintAttempt < BilibiliCookieService.FINGERPRINT_RETRY_MIN_MS) {
      return; // 失败冷却期内不再尝试，降级请求
    }
    this.lastFingerprintAttempt = now;
    const init = this.fetchFingerprint().finally(() => {
      if (!this.fingerprintReady) {
        this.fingerprintInit = null; // 失败则冷却后重试
      }
    });
    this.fingerprintInit = init;
    await init;
  }

  private async fetchFingerprint(): Promise<void> {
    try {
      const json = await httpGet('https://api.bilibili.com/x/frontend/finger/spi', {
        timeoutMs: 10_000, // 防挂起：无响应超时会污染缓存的 fingerprintInit，导致后续 getCookieHeader 永久卡死
      });
      const data = json.data ?? {};
      const b3 = data.b_3 ?? '';
      if (b3 === '') {
        // 抛错走降级路径：fingerprintReady 保持 false，冷却后重试
        throw new Error('Bilibili fingerprint spi returned no buvid3');
      }
      this.buvid3 = b3;
      this.buvid4 = data.b_4 ?? '';
      // 文档：无 Cookie 请求时 b_nut 为响应生成时刻的 UNIX 秒级时间戳
      this.bNut = String(Math.floor(Date.now() / 1000));
      this.fingerprintReady = true;
      console.log(`[BILIBILI] device fingerprint acquired: buvid3=${this.buvid3}`);
    } catch (e) {
      // 降级：无指纹也能请求，只是风控概率升高
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[BILIBILI] device fingerprint init failed: ${msg}`);
    }
  }

  // ==================== bili_ticket ====================

  private async ensureTicket(): Promise<void> {
    if (this.ticketFresh()) return;
    if (this.ticketInit != null) {
      return this.ticketInit;
    }
    const now = Date.now();
    if (now - this.lastTicketAttempt < BilibiliCookieService.TICKET_RETRY_MIN_MS) {
      return; // 失败冷却期内不再尝试
    }
    this.lastTicketAttempt = now;
    const init = this.fetchTicket().finally(() => {
      // 无论成败都清空 ticketInit：
      //  成功 → 由顶部 ticketFresh() 门控短路，过期后能重新进入本段刷新；
      //  失败 → 由冷却时间（TICKET_RETRY_MIN_MS）避免频繁重试。
      this.ticketInit = null;
    });
    this.ticketInit = init;
    await init;
  }

  private ticketFresh(): boolean {
    return (
      this.biliTicket != null &&
      this.biliTicket !== '' &&
      Date.now() - this.ticketFetchTime < BilibiliCookieService.TICKET_REFRESH_MS
    );
  }

  private async fetchTicket(): Promise<void> {
    try {
      const ts = Math.floor(Date.now() / 1000);
      const hexSign = hmacSha256Hex(BilibiliCookieService.TICKET_SECRET, 'ts' + ts);
      const uri =
        'https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket' +
        `?key_id=ec02&hexsign=${hexSign}&context[ts]=${ts}&csrf=`;

      const json = await httpGet(uri, { timeoutMs: 10_000 }); // 防挂起：无响应超时会污染缓存的 ticketInit

      if (json.code === 0) {
        const data = json.data ?? {};
        const ticket = data.ticket ?? '';
        if (ticket !== '') {
          this.biliTicket = ticket;
          this.ticketFetchTime = Date.now();
          console.log('[BILIBILI] bili_ticket acquired (valid for 3 days).');
          // 收割 WBI img/sub key（文档：ticket 响应的 nav 即最新 key）
          const img = data.nav?.img ?? '';
          const sub = data.nav?.sub ?? '';
          if (img !== '' && sub !== '') {
            this.imgKey = BilibiliCookieService.getFileName(img);
            this.subKey = BilibiliCookieService.getFileName(sub);
            this.wbiKeyTime = Date.now();
            console.log('[BILIBILI] WBI keys harvested from bili_ticket response.');
          }
        } else {
          console.warn('[BILIBILI] bili_ticket response missing ticket field');
        }
      } else {
        console.warn(`[BILIBILI] bili_ticket generation failed, code: ${json.code}`);
      }
    } catch (e) {
      // 降级（与 Java 的 onErrorResume 一致）
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[BILIBILI] bili_ticket generation failed: ${msg}`);
    }
  }

  // ==================== 工具 ====================

  /** 以完整 Cookie 为基础，运行期刷新 bili_ticket 后替换回，其余字段保持浏览器原样。 */
  private buildCookie(): string {
    let base = this.fullCookie;
    if (this.biliTicket != null && this.biliTicket !== '') {
      base = BilibiliCookieService.replaceCookie(base ?? '', 'bili_ticket', this.biliTicket);
    }
    return base ?? '';
  }

  /** 替换（或追加）Cookie 串中指定键的值。 */
  private static replaceCookie(cookie: string, name: string, value: string): string {
    const token = name + '=';
    const replacement = token + value;
    if (cookie.includes(token)) {
      return cookie.replace(new RegExp(token + '[^;]*'), () => replacement);
    }
    return cookie + '; ' + replacement;
  }

  private static getFileName(url: string): string {
    const parts = url.split('/');
    const file = parts[parts.length - 1];
    return file.split('.')[0];
  }
}

function hmacSha256Hex(key: string, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}
