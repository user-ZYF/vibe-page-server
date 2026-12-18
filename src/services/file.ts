import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pipeline, finished } from 'node:stream/promises';
import path from 'node:path';
import { BizException } from '../common/biz-exception.js';
import { ResultCodeEnum } from '../constants/result-code.js';
import type { ChunkDescriptor, FileCheckResult, FileChunkResult } from '../types/file.js';

/** 上传根目录 */
export const UPLOAD_DIR = path.resolve(import.meta.dirname, '../../uploads');
const TMP_DIR = path.join(UPLOAD_DIR, 'tmp');

/** 分片临时目录最大存活时间（超过视为中断残留，由定时任务清理） */
export const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** MD5 十六进制（32 位），同时防止路径穿越 */
const HASH_RE = /^[a-f0-9]{32}$/;

/** 合法扩展名（小写字母数字，最长 10） */
const EXT_RE = /^[a-z0-9]{1,10}$/;

/** 校验并返回文件 hash */
export function assertFileHash(value: unknown, field = 'fileHash'): string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) {
    throw new BizException(ResultCodeEnum.BAD_REQUEST, `${field} 参数格式错误`);
  }
  return value;
}

/** 从文件名提取合法扩展名（无扩展名返回空串） */
function resolveExt(fileName: string): string {
  const ext = path.extname(fileName).slice(1).toLowerCase();
  return EXT_RE.test(ext) ? ext : '';
}

/** 合并后文件的磁盘路径 */
function finalPath(fileHash: string, ext: string): string {
  return path.join(UPLOAD_DIR, ext ? `${fileHash}.${ext}` : fileHash);
}

/** 查找已合并的文件（fileHash 或 fileHash.xxx），避免同一内容因扩展名不同重复落盘 */
function findMerged(fileHash: string): string | undefined {
  if (!fs.existsSync(UPLOAD_DIR)) return undefined;
  const name = fs
    .readdirSync(UPLOAD_DIR)
    .find((n) => n === fileHash || n.startsWith(`${fileHash}.`));
  return name ? path.join(UPLOAD_DIR, name) : undefined;
}

/**
 * 校验请求状态
 * @param fileHash 文件 MD5
 * @param fileName 原始文件名
 * @param chunks 客户端的分片清单
 */
export async function checkUpload(
  fileHash: string,
  fileName: string,
  chunks: ChunkDescriptor[],
): Promise<FileCheckResult> {
  const ext = resolveExt(fileName);
  const final = finalPath(fileHash, ext);
  const merged = findMerged(fileHash);
  if (merged) {
    return { url: `/uploads/${path.basename(merged)}` };
  }
  const tmpDir = path.join(TMP_DIR, fileHash);
  // 分片以 index-chunkHash 命名
  const wanted = new Set(chunks.map((chunk) => `${chunk.index}-${chunk.hash}`));
  const present = new Set(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []);
  for (const name of present) {
    // 删除没有在序列中出现的分片数据
    if (!wanted.has(name)) fs.rmSync(path.join(tmpDir, name));
  }
  const needed = chunks.filter((c) => !present.has(`${c.index}-${c.hash}`)).map((c) => c.index);
  if (needed.length > 0) {
    return { needed };
  }

  // 分片全齐但 final 不存在：补跑一次合并，失败则数据已清空，让客户端重传
  try {
    await mergeChunks(tmpDir, final, fileHash, chunks);
  } catch {
    return { needed: chunks.map((c) => c.index) };
  }
  return { url: `/uploads/${path.basename(final)}` };
}

/**
 * 保存一个分片；全部到齐时合并并返回文件 URL
 * @param fileHash 文件 MD5
 * @param ext 扩展名
 * @param index 分片序号
 * @param chunkHash 分片 MD5（服务端重算校验完整性）
 * @param totalChunks 分片总数
 * @param chunks 完整分片清单（序号 + 分片 MD5，合并时确定文件名与顺序）
 * @param data 分片内容
 */
export async function saveChunk(
  fileHash: string,
  fileName: string,
  index: number,
  chunkHash: string,
  totalChunks: number,
  chunks: ChunkDescriptor[],
  data: Buffer,
): Promise<FileChunkResult> {
  if (index < 0 || index >= totalChunks) {
    throw new BizException(ResultCodeEnum.BAD_REQUEST, 'index 参数格式错误');
  }
  const ext = resolveExt(fileName);
  const final = finalPath(fileHash, ext);
  // 已合并过的文件直接忽略迟到分片，不再重复写盘
  if (findMerged(fileHash)) {
    return {};
  }
  const tmpDir = path.join(TMP_DIR, fileHash);
  const chunkPath = path.join(tmpDir, `${index}-${chunkHash}`);
  // 串行化可能导致分片已被保存过
  if (!fs.existsSync(chunkPath)) {
    // 服务器不能直接信任客户端传的分片哈希，需要自身重新校验一次，防止分片数据传输时损坏或恶意构造hash
    if (createHash('md5').update(data).digest('hex') !== chunkHash) {
      throw new BizException(ResultCodeEnum.BAD_REQUEST, '分片校验失败');
    }
    // 自动创建父目录，目录已存在时不报错
    fs.mkdirSync(tmpDir, { recursive: true });
    // 分片在临时目录中以 index-chunkHash 命名，天然隔离不同切分方案
    fs.writeFileSync(chunkPath, data);
  }

  // 是否所有分片均已到齐
  const allPresent = chunks.every((c) => fs.existsSync(path.join(tmpDir, `${c.index}-${c.hash}`)));
  if (!allPresent) {
    return {};
  }
  // 合并并校验整文件（失败抛错且数据已清空）
  await mergeChunks(tmpDir, final, fileHash, chunks);
  return { url: `/uploads/${path.basename(final)}` };
}

/** 流式计算文件 MD5 */
async function fileMd5(filePath: string): Promise<string> {
  const hash = createHash('md5');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/**
 * 流式合并分片并校验整文件 MD5：成功清理临时目录，失败清空数据并抛错
 * @param tmpDir 分片临时目录
 * @param final 合并目标文件路径
 * @param fileHash 文件 MD5（校验合并结果用）
 * @param chunks 分片清单（确定合并顺序与文件名）
 */
async function mergeChunks(
  tmpDir: string,
  final: string,
  fileHash: string,
  chunks: ChunkDescriptor[],
): Promise<void> {
  const writer = fs.createWriteStream(final);
  try {
    // 按索引升序排序
    const sorted = [...chunks].sort((a, b) => a.index - b.index);
    // 按顺序合并分片
    for (const c of sorted) {
      // for await of保证任意时刻内存只有一个分片数据
      const reader = fs.createReadStream(path.join(tmpDir, `${c.index}-${c.hash}`));
      // end: false让外部自己处理end流程，pipeline内部不主动end
      await pipeline(reader, writer, { end: false });
    }
    // 开始关闭，此时缓冲区中仍可能存在残余数据
    writer.end();
    // 等残余数据也写入完成后才结束函数
    await finished(writer);
  } catch (err) {
    // 合并失败时销毁写入流并删除残缺的合并文件，避免误认为合并完成
    writer.destroy();
    fs.rmSync(final, { force: true });
    throw err;
  }
  // 校验合并文件的 MD5 是否与客户端声称的一致，防止分片损坏或恶意抢注 hash
  if ((await fileMd5(final)) !== fileHash) {
    fs.rmSync(final, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new BizException(ResultCodeEnum.BAD_REQUEST, '文件校验失败');
  }
  // 删除目录以及内部的分片数据文件，目录不存在时不报错
  fs.rmSync(tmpDir, { recursive: true, force: true });
}


/**
 * 清理分片临时目录：删除最后修改时间超过 maxAgeMs 的目录（中断上传的残留）
 * @param maxAgeMs 临时目录最大存活时间（毫秒），默认 TMP_MAX_AGE_MS
 * @returns 删除的目录数
 */
export function cleanTmpDirs(maxAgeMs = TMP_MAX_AGE_MS): number {
  if (!fs.existsSync(TMP_DIR)) return 0;

  const deadline = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of fs.readdirSync(TMP_DIR)) {
    const dir = path.join(TMP_DIR, name);
    try {
      if (fs.statSync(dir).mtimeMs > deadline) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // 目录被并发删除或删除失败时跳过，不影响其他目录清理
    }
  }
  return removed;
}
