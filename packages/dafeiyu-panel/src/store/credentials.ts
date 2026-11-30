/**
 * 面板登录密码凭据（浏览器密码登录的唯一事实源）。
 *
 * 硬约束：
 *   - 文件名固定（由 config 派生），不接受任何路径参数；
 *   - 只存 scrypt 派生结果（salt + hash + 参数），**不存明文、不回显**；
 *   - 落盘内容严格校验：被手工改坏时拒绝使用，而不是静默当成「没设过密码」；
 *   - 原子写：临时文件 + rename，权限 0600。
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { HttpError } from "../errors.js";

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/** scrypt 参数：128 * N * r = 16MB，Node 默认 maxmem 32MB 足够，这里显式给 64MB 余量。 */
export const SCRYPT_PARAMS = { n: 16_384, r: 8, p: 1, keylen: 64 } as const;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const SALT_BYTES = 16;

export interface CredentialRecord {
  version: 1;
  algo: "scrypt";
  /** base64 编码的盐与派生结果。 */
  salt: string;
  hash: string;
  n: number;
  r: number;
  p: number;
  keylen: number;
  createdAt: string;
  updatedAt: string;
}

/** 密码规范化：去首尾空白后校验长度；两端一致，避免「看起来一样却登不进」。 */
export function normalizePassword(input: unknown): string {
  if (typeof input !== "string") throw new HttpError(400, "password 必须是字符串");
  const text = input.trim();
  if (text.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, `密码至少 ${MIN_PASSWORD_LENGTH} 位`);
  }
  if (text.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, `密码最长 ${MAX_PASSWORD_LENGTH} 位`);
  }
  return text;
}

function derive(password: string, salt: Buffer, params: { n: number; r: number; p: number; keylen: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      params.keylen,
      { N: params.n, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function createCredential(password: string): Promise<CredentialRecord> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, SCRYPT_PARAMS);
  const now = new Date().toISOString();
  return {
    version: 1,
    algo: "scrypt",
    salt: salt.toString("base64"),
    hash: hash.toString("base64"),
    ...SCRYPT_PARAMS,
    createdAt: now,
    updatedAt: now,
  };
}

/** 恒定时间比对；参数取自记录本身（升级参数后旧记录仍可验证）。 */
export async function verifyCredential(record: CredentialRecord, password: string): Promise<boolean> {
  const salt = Buffer.from(record.salt, "base64");
  const expected = Buffer.from(record.hash, "base64");
  const actual = await derive(password, salt, record);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** 严格校验落盘记录；任何字段不合规都当成损坏，直接拒用。 */
function assertRecord(value: unknown): CredentialRecord {
  const raw = value as Record<string, unknown> | null;
  const ok =
    !!raw &&
    typeof raw === "object" &&
    raw.version === 1 &&
    raw.algo === "scrypt" &&
    typeof raw.salt === "string" &&
    typeof raw.hash === "string" &&
    typeof raw.createdAt === "string" &&
    intInRange(raw.n, 1_024, 1_048_576) &&
    intInRange(raw.r, 1, 32) &&
    intInRange(raw.p, 1, 16) &&
    intInRange(raw.keylen, 16, 128);
  if (!ok) {
    throw new HttpError(500, "凭据文件格式不对：删掉 data/panel/credentials.json 后刷新页面重设密码");
  }
  return raw as unknown as CredentialRecord;
}

/** 读凭据；没设过密码返回 null，文件存在但损坏则抛 500（不静默放行）。 */
export async function readCredential(file: string): Promise<CredentialRecord | null> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(500, "凭据文件不是合法 JSON：删掉 data/panel/credentials.json 后刷新页面重设密码");
  }
  return assertRecord(parsed);
}

export async function writeCredential(file: string, record: CredentialRecord): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
}