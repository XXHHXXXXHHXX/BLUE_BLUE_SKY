/** 服务端异步 IO 小工具
 *
 * Next.js API 路由运行在单个 Node 事件循环上：任何大文件的同步读写、
 * 或长时间不 await 的 CPU 循环，都会阻塞整个进程，导致其他页面请求全部卡住。
 *
 * 这里提供两类工具：
 * - yieldToEventLoop：在长循环中主动让出事件循环，让其他请求得到处理
 * - 异步读写 JSON：大文件走 fs.promises，避免 readFileSync 卡住事件循环
 */
import fs from 'fs';
import path from 'path';

/** 让出一次事件循环，使排队的 HTTP 请求有机会执行 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 异步读取 JSON，文件不存在或解析失败返回 null */
export async function readJsonFileAsync<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf-8');
    if (!raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 异步读取 JSON 数组，文件不存在/解析失败返回空数组 */
export async function readJsonArrayAsync<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** 异步流式写入 JSON 数组，避免单次 JSON.stringify 超长字符串并让出事件循环 */
export async function writeJsonArrayAsync(
  filePath: string,
  items: unknown[],
  yieldEvery = 200,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const stream = fs.createWriteStream(filePath);
  const write = (chunk: string) =>
    new Promise<void>((resolve, reject) => {
      stream.write(chunk, (err) => (err ? reject(err) : resolve()));
    });
  try {
    await write('[');
    for (let i = 0; i < items.length; i += 1) {
      if (i > 0) await write(',');
      await write(JSON.stringify(items[i]));
      if (i % yieldEvery === yieldEvery - 1) await yieldToEventLoop();
    }
    await write(']');
  } finally {
    await new Promise<void>((resolve) => stream.end(resolve));
  }
}
