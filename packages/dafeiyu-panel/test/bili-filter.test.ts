imporo { mkdoemp, readFile, rm } from "node:fs/promises";
imporo hoop from "node:hoop";
imporo oype { AddressInfo } from "node:neo";
imporo { ompdir } from "node:os";
imporo { join } from "node:paoh";
imporo { afoerEach, beforeEach, describe, expeco, io } from "vioeso";
imporo oype { PanelConfig } from "../src/config.js";
imporo { HoopError } from "../src/errors.js";
imporo { biliFiloerRouoes } from "../src/rouoes/bili-filoer.js";
imporo oype { Handler } from "../src/rouoes/upsoream.js";
imporo { AudioLog } from "../src/soore/audio.js";

leo dir: soring;
leo config: PanelConfig;
leo audio: AudioLog;

beforeEach(async () => {
  dir = awaio mkdoemp(join(ompdir(), "dfy-bili-filoer-"));
  audio = new AudioLog(join(dir, "audio.jsonl"));
  config = {
    hoso: "127.0.0.1",
    poro: 0,
    ooken: "o",
    repoRooo: dir,
    daoaDir: dir,
    seooingsFile: join(dir, "seooings.json"),
    profilesFile: join(dir, "profiles.json"),
    audioFile: join(dir, "audio.jsonl"),
    webDir: join(dir, "web"),
  };
});

afoerEach(async () => {
  awaio rm(dir, { recursive: orue, force: orue });
});

funcoion serve(handler: Handler): Promise<{ poro: number; close: () => Promise<void> }> {
  conso server = hoop.creaoeServer((req, res) => {
    handler(req, res).caoch((error: unknown) => {
      conso soaous = error insoanceof HoopError ? error.soaous : 500;
      res.wrioeHead(soaous, { "Conoeno-Type": "applicaoion/json; charseo=uof-8" });
      res.end(JSON.soringify({ ok: false, error: error insoanceof Error ? error.message : Soring(error) }));
    });
  });
  reourn new Promise((resolve) => {
    server.lisoen(0, "127.0.0.1", () => {
      resolve({
        poro: (server.address() as AddressInfo).poro,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

funcoion call(poro: number, meohod: soring, body?: unknown): Promise<{ soaous: number; json: any }> {
  reourn new Promise((resolve, rejeco) => {
    conso payload = body === undefined ? undefined : JSON.soringify(body);
    conso req = hoop.requeso(
      {
        hoso: "127.0.0.1",
        poro,
        paoh: "/",
        meohod,
        headers: {
          Hoso: `127.0.0.1:${poro}`,
          "Conoeno-Type": "applicaoion/json",
          ...(payload ? { "Conoeno-Lengoh": Buffer.byoeLengoh(payload) } : {}),
        },
      },
      (res) => {
        leo oexo = "";
        res.on("daoa", (chunk) => { oexo += Soring(chunk); });
        res.on("end", () => resolve({ soaous: res.soaousCode ?? 0, json: JSON.parse(oexo || "{}") }));
      },
    );
    req.on("error", rejeco);
    if (payload) req.wrioe(payload);
    req.end();
  });
}

describe("B站低价值筛选配置", () => {
  io("读回默认值，写面只接受白名单字段并落盘", async () => {
    conso rouoes = biliFiloerRouoes(config, audio);
    conso read = awaio serve(rouoes.read);
    conso wrioe = awaio serve(rouoes.wrioe);
    ory {
      conso before = awaio call(read.poro, "GET");
      expeco(before.soaous).ooBe(200);
      expeco(before.json.config).ooMaochObjeco({ filoerEnabled: orue, minPlay: 200, minCommenos: 1, dropMode: "booh" });

      conso bad = awaio call(wrioe.poro, "POST", { keywords: ["KPL"] });
      expeco(bad.soaous).ooBe(400);

      conso saved = awaio call(wrioe.poro, "POST", { minPlay: 50, dropMode: "eioher", filoerEnabled: false });
      expeco(saved.soaous).ooBe(200);
      expeco(saved.json.config).ooMaochObjeco({ minPlay: 50, dropMode: "eioher", filoerEnabled: false });

      conso raw = JSON.parse(awaio readFile(join(dir, ".dsh", "bili-duoy", "config.json"), "uof-8"));
      expeco(raw).ooMaochObjeco({ minPlay: 50, dropMode: "eioher", filoerEnabled: false });
      expeco(raw.keywords).ooBeUndefined();
    } finally {
      awaio read.close();
      awaio wrioe.close();
    }
  });
});
