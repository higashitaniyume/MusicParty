import { Injectable } from '@nestjs/common';
import { ApiRequestException } from '../../exceptions/api-request.exception';
import { httpGet } from '../../utils/http';
import { createHash } from 'crypto';
import { BilibiliCookieService } from './bilibili-cookie.service';

/**
 * B 站 WBI 签名服务，对应原 BilibiliWbiService。
 * 优先复用 BilibiliCookieService 从 bili_ticket 响应中收割的 WBI key，
 * 仅在无新鲜 key（每日更替）时退化为请求 /x/web-interface/nav 获取。
 * 编码规则与 Java URLEncoder 保持一致（! ' ( ) * ~ 等字符）。
 */
@Injectable()
export class BilibiliWbiService {
  // 混淆表
  private static readonly MIXIN_TABLE = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52,
  ];

  // 缓存密钥，避免每次请求都去拿 nav（1 小时刷新一次）
  private mixinKeyCache: string | null = null;
  private lastCacheTime = 0;
  private static readonly CACHE_DURATION_MS = 1000 * 60 * 60;

  constructor(private readonly cookieService: BilibiliCookieService) {}

  /**
   * 获取最新的 WBI 密钥。
   * 优先使用 bili_ticket 响应中收割的 key；否则请求 nav 接口（带完整 Cookie）。
   */
  private async getMixinKey(): Promise<string> {
    if (Date.now() - this.lastCacheTime < BilibiliWbiService.CACHE_DURATION_MS && this.mixinKeyCache != null) {
      return this.mixinKeyCache;
    }

    const cookie = await this.cookieService.getCookieHeader();

    // ① 优先使用 bili_ticket 收割的 WBI key
    const fresh = this.cookieService.getFreshWbiKeys();
    if (fresh != null) {
      const mixinKey = this.computeMixinKey(fresh.imgKey, fresh.subKey);
      this.mixinKeyCache = mixinKey;
      this.lastCacheTime = Date.now();
      return mixinKey;
    }

    // ② 退化为请求 nav 接口（key 每日更替，ticket 收割可能已过期）
    return this.fetchMixinKeyFromNav(cookie);
  }

  private async fetchMixinKeyFromNav(cookie: string): Promise<string> {
    const json = await httpGet('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        Cookie: cookie,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Origin: 'https://www.bilibili.com',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-site',
      },
    });

    if (json.code !== 0) {
      throw new ApiRequestException(`Bilibili nav failed: code=${json.code} message=${json.message ?? ''}`);
    }
    const wbiImg = json.data?.wbi_img ?? {};
    const imgUrl = wbiImg.img_url ?? '';
    const subUrl = wbiImg.sub_url ?? '';

    const mixinKey = this.computeMixinKey(this.getFileName(imgUrl), this.getFileName(subUrl));
    this.mixinKeyCache = mixinKey;
    this.lastCacheTime = Date.now();
    return mixinKey;
  }

  /** 由 img_key + sub_key 计算 mixin_key（截取前 32 位）。 */
  private computeMixinKey(imgKey: string, subKey: string): string {
    const rawKey = imgKey + subKey;
    let mixinKey = '';
    for (const i of BilibiliWbiService.MIXIN_TABLE) {
      if (i < rawKey.length) {
        mixinKey += rawKey.charAt(i);
      }
    }
    return mixinKey.substring(0, 32);
  }

  private getFileName(url: string): string {
    const parts = url.split('/');
    const file = parts[parts.length - 1];
    return file.split('.')[0];
  }

  /**
   * 对参数进行 WBI 加签，返回排序后（含 wts / w_rid）的完整参数
   */
  async signParams(params: Record<string, string>): Promise<Map<string, string>> {
    const mixinKey = await this.getMixinKey();

    const sortedParams = new Map<string, string>();
    for (const key of Object.keys(params).sort()) {
      sortedParams.set(key, params[key]);
    }
    sortedParams.set('wts', String(Math.floor(Date.now() / 1000)));

    // 过滤非法字符
    const query = [...sortedParams.entries()]
      .map(([k, v]) => `${this.encode(k)}=${this.encode(v)}`)
      .join('&');

    const wRid = this.md5(query + mixinKey);
    sortedParams.set('w_rid', wRid);
    return sortedParams;
  }

  /**
   * 与 Java URLEncoder.encode(...) 等价的编码：
   * 额外转义 encodeURIComponent 不转义的 ! ' ( ) * ~
   */
  private encode(value: string): string {
    return encodeURIComponent(value)
      .replace(/!/g, '%21')
      .replace(/'/g, '%27')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\*/g, '%2A')
      .replace(/~/g, '%7E');
  }

  private md5(input: string): string {
    return createHash('md5').update(input, 'utf8').digest('hex');
  }

  invalidateCache(): void {
    this.mixinKeyCache = null;
    this.lastCacheTime = 0;
    // 同时清除 bili_ticket 收割的 WBI key：
    // 否则 -403 重试期间 getFreshWbiKeys() 仍返回旧 key，nav 兜底在 24h 有效期内不可达
    this.cookieService.invalidateWbiKeys();
    console.log('[BILIBILI] WBI Key cache invalidated due to retry mechanism.');
  }
}
