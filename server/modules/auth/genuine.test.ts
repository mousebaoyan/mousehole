import { testClient } from "hono/testing";
import { generateKeyPairSync, type KeyObject, sign, X509Certificate } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import assetlinks from "../../../public/.well-known/assetlinks.json" with { type: "json" };
import { as, createUser, login } from "../../../test/fixtures.ts";
import { app } from "../../app.ts";
import { db } from "../../platform/db.ts";
import { type Refusal, refusalOf } from "./genuine.ts";
import { setGenuine } from "./service.ts";

const api = testClient(app).api.v1;

// ---- Certificates as phones make them, put together piece by piece

const [BOOLEAN, INTEGER, BITS, OCTETS, OID, ENUM, UTF8, TIME] = [1, 2, 3, 4, 6, 10, 12, 24];
const [SEQUENCE, SET] = [0x30, 0x31];
const VERSION = 0xa0;
const EXTENSIONS = 0xa3;
const ROOT_OF_TRUST = [0xbf, 0x85, 0x40];
const APPLICATION = [0xbf, 0x85, 0x45];

function der(tag: number | number[], ...content: (Buffer | string | number)[]) {
  const body = Buffer.concat(
    content.map((c) =>
      typeof c === "number" ? Buffer.from([c]) : typeof c === "string" ? Buffer.from(c, "hex") : c,
    ),
  );
  const { length } = body;
  const size = length < 128 ? [length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag].flat()), Buffer.from(size), body]);
}

type Made = { name: string; key: KeyObject; certificate: X509Certificate };

let serial = 0x51;

const ATTESTATION = "2b06010401d679020111";
const SENT = "2b06010401d67902011e";

// Signed `by` another, or by itself. `extensions` by their names; `of` is a key it says to be of.
function made(
  name: string,
  by?: Made,
  {
    extensions = {},
    until = "2040",
    of,
  }: { extensions?: Record<string, Buffer>; until?: string; of?: KeyObject } = {},
): Made {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const named = (n: string) =>
    der(SEQUENCE, der(SET, der(SEQUENCE, der(OID, "550403"), der(UTF8, Buffer.from(n)))));
  const time = (year: string) => der(TIME, Buffer.from(`${year}0101000000Z`));
  const algorithm = der(SEQUENCE, der(OID, "2a8648ce3d040302"));
  const extra = Object.entries(extensions).map(([id, body]) =>
    der(SEQUENCE, der(OID, id), der(OCTETS, body)),
  );
  const signed = der(
    SEQUENCE,
    der(VERSION, der(INTEGER, 2)),
    der(INTEGER, serial++),
    algorithm,
    named(by?.name ?? name),
    der(SEQUENCE, time("2020"), time(until)),
    named(name),
    (of ?? publicKey).export({ type: "spki", format: "der" }),
    ...(extra.length > 0 ? [der(EXTENSIONS, der(SEQUENCE, ...extra))] : []),
  );
  const signature = sign("sha256", signed, by?.key ?? privateKey);
  const raw = der(SEQUENCE, signed, algorithm, der(BITS, 0, signature));
  return { name, key: privateKey, certificate: new X509Certificate(raw) };
}

const { package_name, sha256_cert_fingerprints } = assetlinks[0].target;
const SIGNATURE = sha256_cert_fingerprints[0].replaceAll(":", "");
const TOKEN = "token-of-this-login";

// What a phone says of a key: by default that this app has it, on a phone as its maker sold it.
function attestation({
  level = 1,
  keeper = 1,
  token = TOKEN,
  name = package_name,
  signature = SIGNATURE,
  locked = 0xff,
  state = 0,
} = {}) {
  const ids = der(
    SEQUENCE,
    der(SET, der(SEQUENCE, der(OCTETS, Buffer.from(name)), der(INTEGER, 9))),
    der(SET, der(OCTETS, signature)),
  );
  const started = der(
    SEQUENCE,
    der(OCTETS, "00".repeat(32)),
    der(BOOLEAN, locked),
    der(ENUM, state),
    der(OCTETS, "11".repeat(32)),
  );
  return der(
    SEQUENCE,
    der(INTEGER, 4),
    der(ENUM, level),
    der(INTEGER, 41),
    der(ENUM, keeper),
    der(OCTETS, Buffer.from(token)),
    der(OCTETS),
    der(SEQUENCE, der(APPLICATION, der(OCTETS, ids))),
    der(SEQUENCE, der(ROOT_OF_TRUST, started)),
  );
}

const root = made("root");

function judged(chain: Made[], revoked: string[] = []): Refusal | null {
  const now = new Date("2026-12-27T00:00:00Z");
  return refusalOf(
    chain.map((c) => c.certificate),
    TOKEN,
    { roots: [root.certificate], revoked: new Set(revoked), now },
  );
}

function key(by: Made | undefined, said?: Parameters<typeof attestation>[0], of?: KeyObject) {
  return made("key", by, { extensions: { [ATTESTATION]: attestation(said) }, of });
}

// A key of a phone's, by way of the one it was made with.
function chainOf(said: Parameters<typeof attestation>[0], top = root) {
  const batch = made("batch", top);
  return [key(batch, said), batch, top];
}

describe("手机的硬件证明登录在鼠兜里", () => {
  test("出自谷歌的根证书、密钥在硬件里、系统没有改过、是鼠兜自己、带着这次登录的令牌，才算", () => {
    expect(judged(chainOf({}))).toBeNull();
    expect(judged(chainOf({ level: 2 }))).toBeNull();
    expect(judged(chainOf({ level: 0 }))).toBe("software");
    expect(judged(chainOf({ keeper: 0 }))).toBe("software");
    expect(judged(chainOf({ name: "cn.someone.else" }))).toBe("other");
    expect(judged(chainOf({ signature: "ab".repeat(32) }))).toBe("other");
    expect(judged(chainOf({ token: "token-of-another-login" }))).toBe("other");
    expect(judged(chainOf({ locked: 0 }))).toBe("unlocked");
    expect(judged(chainOf({ state: 1 }))).toBe("unlocked");
    // Neither yes nor no, which no phone says that keeps to the rules.
    expect(judged(chainOf({ locked: 1 }))).toBe("unlocked");
    expect(judged(chainOf({}, made("someone's root")))).toBe("chain");
  });

  test("用别的应用得到的密钥再签一张，说自己是鼠兜的，不算", () => {
    const [own, ...above] = chainOf({ name: "cn.someone.else" });
    expect(judged([key(own), own, ...above])).toBe("chain");
  });

  test("中间少一张、换成别人签的，或者自己造一张写着谷歌公钥的，不算", () => {
    const [own] = chainOf({});
    expect(judged([own, root])).toBe("chain");
    expect(judged([own, made("batch", root), root])).toBe("chain");
    expect(judged([])).toBe("chain");
    expect(judged([key(undefined, {}, root.certificate.publicKey)])).toBe("chain");
  });

  test("密钥被吊销的不算；下发的密钥看有效期，出厂写进去的过期了照样算", () => {
    const chain = chainOf({});
    const batch = chain[1].certificate.serialNumber.toLowerCase();
    expect(judged(chain, [batch])).toBe("revoked");
    const made2025 = made("batch", root, { until: "2025" });
    expect(judged([key(made2025), made2025, root])).toBeNull();
    const extensions = { [SENT]: Buffer.alloc(0) };
    for (const [until, refused] of [
      ["2025", "expired"],
      ["2027", null],
    ] as const) {
      const sent = made("sent", root, { until, extensions });
      expect(judged([key(sent), sent, root])).toBe(refused);
    }
  });
});

async function phone() {
  const { id } = await createUser();
  return { id, who: as(await login(id)) };
}

async function whoIsAt(who: { headers: Record<string, string> }) {
  const res = await api.me.$get({}, who);
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()).by;
}

describe("登录后的证明", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("通过的登录按鼠兜算，同一个人别的登录不变", async () => {
    const { id, who } = await phone();
    const { id: session } = await db
      .selectFrom("sessions")
      .select("id")
      .where("user_id", "=", id)
      .executeTakeFirstOrThrow();
    await setGenuine(session);
    expect(await whoIsAt(who)).toBe("app");
    expect(await whoIsAt(as(await login(id)))).toBe("person");
  });

  test("没通过的说明原因，照常使用；看不懂的证书和取不到吊销名单时不下结论", async () => {
    const { who } = await phone();
    const prove = (certificates: string[]) =>
      api.me.phone.proof.$put({ json: { certificates } }, who);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    const chain = chainOf({}).map((c) => c.certificate.raw.toString("base64"));
    expect((await prove(chain)).status).toBe(503);

    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ entries: {} })));
    const res = await prove(chain);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ genuine: false, refused: "chain" });
    expect(await whoIsAt(who)).toBe("person");
    expect((await prove([Buffer.from("not a certificate").toString("base64")])).status).toBe(400);

    // A day later the list is due again, and the last one does while there is no other.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect((await prove(chain)).status).toBe(200);
  });
});
