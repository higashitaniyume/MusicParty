/**
 * STOMP 1.2 协议引擎（服务端）。
 * 行为对齐 Spring Messaging 的 STOMP 实现：帧格式、心跳协商、ERROR 帧语义。
 */

export interface StompHeaders {
  [key: string]: string;
}

export class StompFrame {
  constructor(
    public readonly command: string,
    public readonly headers: StompHeaders,
    public readonly body: string,
  ) {}
}

const TERMINATOR = Buffer.from('\x00');
const LF = Buffer.from('\n');

/** 将帧编码为 Buffer（含 content-length 与结尾空字节） */
export function encodeFrame(command: string, headers: StompHeaders, body = ''): Buffer {
  let out = command + '\n';
  for (const [key, value] of Object.entries(headers)) {
    out += `${key}:${value}\n`;
  }
  const bodyBuffer = Buffer.from(body, 'utf8');
  out += `content-length:${bodyBuffer.length}\n`;
  out += '\n';
  return Buffer.concat([Buffer.from(out, 'utf8'), bodyBuffer, TERMINATOR]);
}

/** 解码帧（忽略心跳字节）。返回 null 表示数据不完整。 */
export function decodeFrame(data: Buffer): { frame: StompFrame | null; consumed: number } {
  const terminatorIdx = data.indexOf(0);
  if (terminatorIdx === -1) {
    return { frame: null, consumed: 0 }; // 数据不完整，等待更多
  }
  const consumed = terminatorIdx + 1;

  // STOMP 帧结构：COMMAND\n headers...\n\n body \x00
  const headerPart = data.subarray(0, terminatorIdx).toString('utf8');
  const blankIdx = headerPart.indexOf('\n\n');

  const headerLines = (blankIdx === -1 ? headerPart : headerPart.substring(0, blankIdx)).split('\n');
  const command = headerLines[0].trim();
  const headers: StompHeaders = {};
  for (let i = 1; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (line.trim() === '') continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    headers[line.substring(0, colonIdx).trim()] = line.substring(colonIdx + 1).trim();
  }

  // body：有 content-length 时按声明字节数取（支持多字节 UTF-8）；否则取空行之后的所有内容
  let body = '';
  const contentLength = headers['content-length'] != null ? Number(headers['content-length']) : null;
  if (contentLength != null && contentLength > 0) {
    const bodyStart = terminatorIdx - contentLength;
    if (bodyStart >= 0) {
      body = data.subarray(bodyStart, terminatorIdx).toString('utf8');
    }
  } else if (blankIdx !== -1) {
    body = headerPart.substring(blankIdx + 2);
  }

  return { frame: new StompFrame(command, headers, body), consumed };
}

/** 心跳协商（STOMP 1.2）：取双方的最大值，0 表示禁用 */
export function negotiateHeartbeat(serverConfig: [number, number], clientConfig: [number, number]): {
  sendInterval: number; // 服务器发送心跳间隔
  checkInterval: number; // 服务器检测客户端心跳间隔
} {
  const [serverTx, serverRx] = serverConfig;
  const [clientTx, clientRx] = clientConfig;
  const sendInterval = serverTx === 0 || clientRx === 0 ? 0 : Math.max(serverTx, clientRx);
  const checkInterval = serverRx === 0 || clientTx === 0 ? 0 : Math.max(serverRx, clientTx);
  return { sendInterval, checkInterval };
}
