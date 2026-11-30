import { spawn } from "node:child_process";

export interface PostResult {
  ok: boolean;
  rpid?: string;
  error?: string;
}

export interface PosterOptions {
  /** Path to the venv python that has bilibili_api installed. */
  pythonPath: string;
  /** Path to tools/post_comment.py. */
  scriptPath: string;
  /** Plugin home holding bili_credential.json (passed as BILI_DUTY_HOME). */
  homeDir: string;
}

/**
 * Build a function that posts a Bilibili comment by spawning the Python
 * poster script. Comment text is piped via stdin to avoid shell-escaping.
 */
export function makePoster(options: PosterOptions) {
  return (bv: string, text: string): Promise<PostResult> =>
    new Promise((resolve) => {
      const child = spawn(options.pythonPath, [options.scriptPath, bv], {
        env: { ...process.env, BILI_DUTY_HOME: options.homeDir },
        windowsHide: true,
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (err += d.toString()));
      child.on("error", (e) => resolve({ ok: false, error: String(e) }));
      child.on("close", () => {
        const line = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
        try {
          const j = JSON.parse(line) as { success?: boolean; rpid?: string; error?: string };
          resolve({ ok: !!j.success, rpid: j.rpid, error: j.error });
        } catch {
          resolve({ ok: false, error: err.trim() || line || "发布器返回不可解析" });
        }
      });
      child.stdin.write(text);
      child.stdin.end();
    });
}
