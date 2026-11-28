import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  extractUserText,
  decide,
  buildUpstreamRequest,
  forwardChatCompletion,
} from "../src/proxy";
import type { Registry } from "../src/config";

const registry: Registry = {
  tiers: {
    L1: { providers: ["zhipu-free"] },
    L2: { providers: ["qwen-primary"] },
  },
  providers: {
    "zhipu-free": {
      name: "zhipu-free",
      base_url: "https://open.bigmodel.cn/api/paas/v4/",
      api_key_env: "ZHIPU_API_KEY",
      model: "glm-4.7-flash",
      tier: "L1",
    },
    "qwen-primary": {
      name: "qwen-primary",
      base_url: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
      api_key_env: "QWEN_TOKEN_PLAN_KEY",
      model: "qwen-max",
      tier: "L2",
      priority: 1,
    },
  },
};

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

describe("decide", () => {
  it("routes short chit-chat to L1", () => {
    const d = decide({ messages: [{ role: "user", content: "在吗" }] }, registry, {
      ZHIPU_API_KEY: "k",
    });
    expect(d.tier).toBe("L1");
    expect(d.provider.name).toBe("zhipu-free");
  });

  it("routes keyword requests to L2", () => {
    const d = decide({ messages: [{ role: "user", content: "帮我写代码" }] }, registry, {
      QWEN_TOKEN_PLAN_KEY: "k",
    });
    expect(d.tier).toBe("L2");
    expect(d.provider.name).toBe("qwen-primary");
  });

  it("requires the chosen provider's key to be present", () => {
    // L1 chosen but key missing → should fall through. Since L1 has only one
    // provider and it has no key, decide() throws (no provider available).
    expect(() =>
      decide({ messages: [{ role: "user", content: "在吗" }] }, registry, {}),
    ).toThrow(/no provider available for tier L1/);
  });
});

describe("buildUpstreamRequest", () => {
  it("swaps model, injects key, and points at provider base_url", () => {
    const body = { model: "client-model", messages: [{ role: "user", content: "hi" }] };
    const out = buildUpstreamRequest(body, registry.providers["zhipu-free"], {
      ZHIPU_API_KEY: "secret-key",
    });
    expect(out.url).toBe("https://open.bigmodel.cn/api/paas/v4/chat/completions");
    expect(out.headers.authorization).toBe("Bearer secret-key");
    expect(out.body.model).toBe("glm-4.7-flash");
  });

  it("normalises trailing slashes on base_url", () => {
    const p = { ...registry.providers["zhipu-free"], base_url: "https://example.com/v1//" };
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
    const resp = await forwardChatCompletion(body, registry.providers["qwen-primary"], {
      QWEN_TOKEN_PLAN_KEY: "qwen-key",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer qwen-key");
    const sent = JSON.parse(init.body as string);
    expect(sent.model).toBe("qwen-max");
    expect(sent.messages[0].content).toBe("hi");
    expect(resp.status).toBe(200);
  });
});
