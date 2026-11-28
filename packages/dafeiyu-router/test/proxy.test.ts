import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  extractUserText,
  hasImage,
  decide,
  buildUpstreamRequest,
  forwardChatCompletion,
} from "../src/proxy";
import type { Registry } from "../src/config";

const registry: Registry = {
  tiers: {
    L1: { providers: ["zhipu-chat", "zhipu-vision"] },
    L2: { providers: ["qwen-coding", "qwen-complex"] },
  },
  providers: {
    "zhipu-chat": {
      name: "zhipu-chat",
      base_url: "https://open.bigmodel.cn/api/paas/v4/",
      api_key_env: "ZHIPU_API_KEY",
      model: "glm-4.7-flash",
      tier: "L1",
      category: "chat",
    },
    "zhipu-vision": {
      name: "zhipu-vision",
      base_url: "https://open.bigmodel.cn/api/paas/v4/",
      api_key_env: "ZHIPU_API_KEY",
      model: "glm-4.6v-flash",
      tier: "L1",
      category: "vision",
    },
    "qwen-coding": {
      name: "qwen-coding",
      base_url: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
      api_key_env: "QWEN_TOKEN_PLAN_KEY",
      model: "deepseek-v4.1-flash-1017",
      tier: "L2",
      category: "coding",
      priority: 1,
    },
    "qwen-complex": {
      name: "qwen-complex",
      base_url: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
      api_key_env: "QWEN_TOKEN_PLAN_KEY",
      model: "qwen4-max",
      tier: "L2",
      category: "complex",
      priority: 1,
    },
  },
};

const envWithKeys = { ZHIPU_API_KEY: "k", QWEN_TOKEN_PLAN_KEY: "k" };

describe("extractUserText", () => {
  it("returns the last user message text", () => {
    const body = {
      messages: [
        { role: "system", content: "you are a fish" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "how are you" },
      ],
    };
    expect(extractUserText(body)).toBe("how are you");
  });

  it("handles content as array of parts", () => {
    const body = {
      messages: [
        { role: "user", content: [{ type: "text", text: "look at this" }, { type: "image_url" }] },
      ],
    };
    expect(extractUserText(body)).toBe("look at this");
  });

  it("returns empty string when there is no user message", () => {
    expect(extractUserText({ messages: [{ role: "system", content: "x" }] })).toBe("");
    expect(extractUserText({})).toBe("");
  });
});

describe("hasImage", () => {
  it("returns true when the last user message has an image_url part", () => {
    expect(
      hasImage({
        messages: [
          { role: "user", content: [{ type: "text", text: "看" }, { type: "image_url", image_url: { url: "x" } }] },
        ],
      }),
    ).toBe(true);
  });

  it("returns false for plain text messages", () => {
    expect(hasImage({ messages: [{ role: "user", content: "hi" }] })).toBe(false);
  });
});

describe("decide", () => {
  it("routes short chit-chat to L1 chat", () => {
    const d = decide({ messages: [{ role: "user", content: "在吗" }] }, registry, envWithKeys);
    expect(d.tier).toBe("L1");
    expect(d.category).toBe("chat");
    expect(d.provider.name).toBe("zhipu-chat");
  });

  it("routes image messages to L1 vision", () => {
    const d = decide(
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] },
      registry,
      envWithKeys,
    );
    expect(d.category).toBe("vision");
    expect(d.provider.name).toBe("zhipu-vision");
  });

  it("routes coding requests to L2 coding model", () => {
    const d = decide({ messages: [{ role: "user", content: "帮我写代码" }] }, registry, envWithKeys);
    expect(d.tier).toBe("L2");
    expect(d.category).toBe("coding");
    expect(d.provider.name).toBe("qwen-coding");
  });

  it("routes keyword requests to L2 complex model", () => {
    const d = decide({ messages: [{ role: "user", content: "帮我总结一下" }] }, registry, envWithKeys);
    expect(d.tier).toBe("L2");
    expect(d.category).toBe("complex");
    expect(d.provider.name).toBe("qwen-complex");
  });

  it("requires the chosen provider's key to be present", () => {
    expect(() =>
      decide({ messages: [{ role: "user", content: "在吗" }] }, registry, {}),
    ).toThrow(/no provider available for category chat/);
  });
});

describe("buildUpstreamRequest", () => {
  it("swaps model, injects key, and points at provider base_url", () => {
    const body = { model: "client-model", messages: [{ role: "user", content: "hi" }] };
    const out = buildUpstreamRequest(body, registry.providers["zhipu-chat"], {
      ZHIPU_API_KEY: "secret-key",
    });
    expect(out.url).toBe("https://open.bigmodel.cn/api/paas/v4/chat/completions");
    expect(out.headers.authorization).toBe("Bearer secret-key");
    expect(out.body.model).toBe("glm-4.7-flash");
  });

  it("normalises trailing slashes on base_url", () => {
    const p = { ...registry.providers["zhipu-chat"], base_url: "https://example.com/v1//" };
    const out = buildUpstreamRequest({}, p, {});
    expect(out.url).toBe("https://example.com/v1/chat/completions");
  });
});

describe("forwardChatCompletion", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs to the upstream URL with the right body and returns the response", async () => {
    const fakeResp = new Response(JSON.stringify({ id: "1", choices: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi.fn().mockResolvedValue(fakeResp);
    vi.stubGlobal("fetch", fetchMock);

    const body = { messages: [{ role: "user", content: "hi" }], stream: false };
    const decision = decide(body, registry, envWithKeys);
    const { response, provider } = await forwardChatCompletion(body, decision, registry, envWithKeys);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://open.bigmodel.cn/api/paas/v4/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer k");
    const sent = JSON.parse(init.body as string);
    expect(sent.model).toBe("glm-4.7-flash");
    expect(response.status).toBe(200);
    expect(provider.name).toBe("zhipu-chat");
  });

  it("falls back to the next provider when upstream returns 429", async () => {
    const rateLimit = new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
    const ok = new Response(JSON.stringify({ id: "1", choices: [] }), { status: 200 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(rateLimit)
      .mockResolvedValueOnce(ok);
    vi.stubGlobal("fetch", fetchMock);

    const body = { messages: [{ role: "user", content: "在吗" }], stream: false };
    const decision = decide(body, registry, envWithKeys);
    const { response, provider } = await forwardChatCompletion(body, decision, registry, envWithKeys);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // first call = zhipu-chat (429), second = next in chain (zhipu-vision same key, or L2)
    expect(response.status).toBe(200);
    expect(provider.name).not.toBe("zhipu-chat");
  });
});
