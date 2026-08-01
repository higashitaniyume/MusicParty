/** 外部 API 相关异常，对应原 ApiRequestException（HTTP 层映射为 502） */
export class ApiRequestException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiRequestException';
  }
}
