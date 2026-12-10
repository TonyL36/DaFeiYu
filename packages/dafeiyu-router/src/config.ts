import { existsSync, readFileSync } from "node:fs";
import yaml from "js-yaml";
import type { Tier, Category } from "./classify";

export interface ProviderConfig {
  name: string;
  base_url: string;
  api_key_env: string;
  model: string;
  tier: Tier;
  /** Fine-grained routing category; omitted = match by tier only. */
  category?: Category;
  priority?: number;
  enabled?: boolean;
  /**
   * 终端的「官方兜底」：降级链里永远排在最后，不会插到别的供应商前面。
   * 用于 DeepSeek 官方这类「有额度就说、没额度才认输」的兜底家（2026-12-10 加）。
   */
  terminal?: boolean;
}

export interface Registry {
  tiers: Record<Tier, { providers: string[] }>;
  providers: Record<string, ProviderConfig>;
}

export function hasKey(provider: ProviderConfig, env: NodeJS.ProcessEnv): boolean {
  const value = env[provider.api_key_env];
  return typeof value === "string" && value.trim().length > 0;
}

export function loadRegistry(filePath: string): Registry {
  const raw = yaml.load(readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object") {
    throw new Error(`invalid registry file: ${filePath}`);
  }
  return raw as Registry;
}

/**
 * 合并手工配置 + 自动导入配置。手工 `configPath` 优先（同名供应商以它为准）；
 * `importedPath` 不存在时退回只有手工配置。
 */
export function loadMergedRegistry(configPath: string, importedPath: string): Registry {
  const base = loadRegistry(configPath);
  if (!importedPath || !existsSync(importedPath)) return base;
  const imported = loadRegistry(importedPath);
  return {
    tiers: { ...base.tiers, ...imported.tiers },
    providers: { ...imported.providers, ...base.providers },
  };
}

/**
 * Read DSH's credentials store ($DSH_HOME/.credentials.yaml) and return its `refs`
 * map (ENV_VAR_NAME -> secret) so the proxy can reuse keys already
 * configured in DSH without duplicating secrets.
 */
export function loadDshCredentials(filePath: string): Record<string, string> {
  const raw = yaml.load(readFileSync(filePath, "utf8")) as { refs?: Record<string, string> };
  return raw?.refs ?? {};
}
