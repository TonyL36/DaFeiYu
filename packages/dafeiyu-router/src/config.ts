import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import type { Tier } from "./classify";

export interface ProviderConfig {
  name: string;
  base_url: string;
  api_key_env: string;
  model: string;
  tier: Tier;
  priority?: number;
  enabled?: boolean;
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
