import { z } from "@hono/zod-openapi";
import { X509Certificate } from "node:crypto";
import assetlinks from "../../../public/.well-known/assetlinks.json" with { type: "json" };
import { AppError } from "../../platform/errors.ts";
import { log } from "../../platform/log.ts";
import { fetchOutside } from "../../platform/outside.ts";

// Whether a login is in the phone app itself (design §6.8). Whatever the app knows, someone can read
// out of it and have a program say, so it isn't the app that says so but the phone: its secure
// hardware makes a key for the app, and a certificate that names the app by package and signature and
// carries what the app asked for it with, which is the login's own token. Android calls it key
// attestation: https://developer.android.com/privacy-and-security/security-key-attestation

const APP = assetlinks[0].target;
const SIGNATURE = Buffer.from(APP.sha256_cert_fingerprints[0].replaceAll(":", ""), "hex");

// Google's roots, one of which every such certificate goes back to: that of keys put into phones as
// they are made, and that of keys phones are sent since. From https://android.googleapis.com/attestation/root.
const ROOTS = [
  `-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJAPHBcqaZ6vUdMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMjIwMzIwMTgwNzQ4WhcNNDIwMzE1MTgw
NzQ4WjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQB8cMqTllHc8U+qCrOlg3H7
174lmaCsbo/bJ0C17JEgMLb4kvrqsXZs01U3mB/qABg/1t5Pd5AORHARs1hhqGIC
W/nKMav574f9rZN4PC2ZlufGXb7sIdJpGiO9ctRhiLuYuly10JccUZGEHpHSYM2G
tkgYbZba6lsCPYAAP83cyDV+1aOkTf1RCp/lM0PKvmxYN10RYsK631jrleGdcdkx
oSK//mSQbgcWnmAEZrzHoF1/0gso1HZgIn0YLzVhLSA/iXCX4QT2h3J5z3znluKG
1nv8NQdxei2DIIhASWfu804CA96cQKTTlaae2fweqXjdN1/v2nqOhngNyz1361mF
mr4XmaKH/ItTwOe72NI9ZcwS1lVaCvsIkTDCEXdm9rCNPAY10iTunIHFXRh+7KPz
lHGewCq/8TOohBRn0/NNfh7uRslOSZ/xKbN9tMBtw37Z8d2vvnXq/YWdsm1+JLVw
n6yYD/yacNJBlwpddla8eaVMjsF6nBnIgQOf9zKSe06nSTqvgwUHosgOECZJZ1Eu
zbH4yswbt02tKtKEFhx+v+OTge/06V+jGsqTWLsfrOCNLuA8H++z+pUENmpqnnHo
vaI47gC+TNpkgYGkkBT6B/m/U01BuOBBTzhIlMEZq9qkDWuM2cA5kW5V3FJUcfHn
w1IdYIg2Wxg7yHcQZemFQg==
-----END CERTIFICATE-----`,
  `-----BEGIN CERTIFICATE-----
MIICIjCCAaigAwIBAgIRAISp0Cl7DrWK5/8OgN52BgUwCgYIKoZIzj0EAwMwUjEc
MBoGA1UEAwwTS2V5IEF0dGVzdGF0aW9uIENBMTEQMA4GA1UECwwHQW5kcm9pZDET
MBEGA1UECgwKR29vZ2xlIExMQzELMAkGA1UEBhMCVVMwHhcNMjUwNzE3MjIzMjE4
WhcNMzUwNzE1MjIzMjE4WjBSMRwwGgYDVQQDDBNLZXkgQXR0ZXN0YXRpb24gQ0Ex
MRAwDgYDVQQLDAdBbmRyb2lkMRMwEQYDVQQKDApHb29nbGUgTExDMQswCQYDVQQG
EwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABCPaI3FO3z5bBQo8cuiEas4HjqCt
G/mLFfRT0MsIssPBEEU5Cfbt6sH5yOAxqEi5QagpU1yX4HwnGb7OtBYpDTB57uH5
Eczm34A5FNijV3s0/f0UPl7zbJcTx6xwqMIRq6NCMEAwDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFFIyuyz7RkOb3NaBqQ5lZuA0QepA
MAoGCCqGSM49BAMDA2gAMGUCMETfjPO/HwqReR2CS7p0ZWoD/LHs6hDi422opifH
EUaYLxwGlT9SLdjkVpz0UUOR5wIxAIoGyxGKRHVTpqpGRFiJtQEOOTp/+s1GcxeY
uR2zh/80lQyu9vAFCj6E4AXc+osmRg==
-----END CERTIFICATE-----`,
].map((pem) => new X509Certificate(pem));

// ---- What is in a certificate

type Part = { tag: number; body: Buffer };

// Tags 0–30 stand for themselves; those of a context, "[704]", come after them here.
const CONTEXT = 1000;

// The parts of a piece of DER, one after another.
function parts(der: Buffer) {
  const found: Part[] = [];
  let at = 0;
  const next = () => {
    if (at >= der.length) throw new RangeError("DER ends too soon");
    return der[at++];
  };
  while (at < der.length) {
    const first = next();
    let tag = first & 0x1f;
    if (tag === 0x1f) {
      tag = 0;
      for (let more = true; more;) {
        const byte = next();
        tag = tag * 128 + (byte & 0x7f);
        more = byte > 0x7f;
      }
    }
    let length = next();
    if (length > 0x7f) {
      let bytes = length & 0x7f;
      for (length = 0; bytes > 0; bytes--) length = length * 256 + next();
    }
    if (at + length > der.length) throw new RangeError("DER ends too soon");
    found.push({
      tag: first >> 6 === 2 ? CONTEXT + tag : tag,
      body: der.subarray(at, at + length),
    });
    at += length;
  }
  return found;
}

// What a part of several is made of, all of them known to be there.
function inside(part: Part | undefined) {
  if (!part) throw new RangeError("Part of the attestation is missing");
  return parts(part.body);
}

const EXTENSIONS = CONTEXT + 3;
// 1.3.6.1.4.1.11129.2.1.17: what the phone attests to.
const ATTESTATION = Buffer.from("2b06010401d679020111", "hex");
// …30: on the keys phones are sent.
const SENT = Buffer.from("2b06010401d67902011e", "hex");

function extensionOf(certificate: X509Certificate, name: Buffer) {
  const [whole] = parts(certificate.raw);
  const [signed] = inside(whole);
  const extensions = inside(signed).find((p) => p.tag === EXTENSIONS);
  if (!extensions) return undefined;
  const [list] = inside(extensions);
  const found = inside(list)
    .map((extension) => inside(extension))
    .find(([id]) => id.body.equals(name));
  return found?.at(-1);
}

const ROOT_OF_TRUST = CONTEXT + 704;
const APPLICATION = CONTEXT + 709;

// Of what software holds the key to: whether it is this app that asked for it.
function isOurs(software: Part) {
  const [packed] = inside(inside(software).find((p) => p.tag === APPLICATION));
  const [ids] = inside(packed);
  const [packages, signatures] = inside(ids);
  return (
    inside(packages).every((one) => inside(one)[0].body.toString() === APP.package_name) &&
    inside(signatures).some((s) => s.body.equals(SIGNATURE))
  );
}

const YES = 0xff;
const VERIFIED = 0;

// Of what hardware holds it to: whether the phone was started with the system its maker signed, and
// takes no other.
function isAsSold(hardware: Part) {
  const [started] = inside(inside(hardware).find((p) => p.tag === ROOT_OF_TRUST));
  const [, locked, state] = inside(started);
  return locked.body[0] === YES && state.body[0] === VERIFIED;
}

// ---- Judging it

// Why the phone's word isn't enough, for the app to count:
// `chain`: it doesn't go back to Google's roots, as with phones not made for them, or is broken;
// `revoked`: its key got out, and anyone may sign with it; `expired`: likewise by now;
// `software`: the key isn't in hardware; `other`: it isn't this app's, or not for this login;
// `unlocked`: the phone runs a system its maker didn't sign, which could say anything.
export const REFUSALS = ["chain", "revoked", "expired", "software", "other", "unlocked"] as const;
export type Refusal = (typeof REFUSALS)[number];

// Where the keys are kept, and what attests to them runs: 0 is in software alone.
const HARDWARE = [1, 2];

function serialOf(certificate: X509Certificate) {
  return certificate.serialNumber.toLowerCase().replace(/^0+/, "");
}

// `chain`: the key's own certificate first, each signed by the one after it.
export function refusalOf(
  chain: X509Certificate[],
  token: string,
  { roots = ROOTS, revoked, now }: { roots?: X509Certificate[]; revoked: Set<string>; now: Date },
): Refusal | null {
  // The last by itself: anyone can put Google's public key into a certificate.
  const signed = chain.every((c, i) => c.verify((chain[i + 1] ?? c).publicKey));
  if (!signed || !roots.some((r) => chain.at(-1)?.publicKey.equals(r.publicKey))) return "chain";
  // Only the key's own: with a key of its own that was attested to, a program could sign another
  // certificate that says anything, and put it in front.
  const [own, ...others] = chain.map((c) => extensionOf(c, ATTESTATION));
  if (!own || others.some((o) => o !== undefined)) return "chain";
  if (chain.some((c) => revoked.has(serialOf(c)))) return "revoked";
  // Keys phones are sent are good for some weeks. Those they were made with stay good past what their
  // certificates say, unless revoked (as Google has it). The key's own says what the phone put there.
  const outdated = chain.slice(1).some((c) => c.validFromDate > now || c.validToDate < now);
  if (outdated && chain.some((c) => extensionOf(c, SENT))) return "expired";
  const [description] = parts(own.body);
  const [, attests, , keeps, challenge, , software, hardware] = inside(description);
  if (![attests, keeps].every((level) => HARDWARE.includes(level.body[0]))) return "software";
  if (!challenge.body.equals(Buffer.from(token)) || !isOurs(software)) return "other";
  return isAsSold(hardware) ? null : "unlocked";
}

// ---- Keys that got out

const DAY_MS = 86_400_000;
const Revocations = z.object({ entries: z.record(z.string(), z.unknown()) });
let list: { revoked: Set<string>; at: number } | undefined;

// By the serial numbers of their certificates. Google asks to look once a day; while it can't be
// reached, the last one it gave does.
async function revokedNow() {
  if (list && Date.now() - list.at < DAY_MS) return list.revoked;
  try {
    const res = await fetchOutside("https://android.googleapis.com/attestation/status", 10_000);
    if (!res.ok) throw new Error(`Revocation list request answered ${res.status}`);
    const { entries } = Revocations.parse(await res.json());
    list = { revoked: new Set(Object.keys(entries)), at: Date.now() };
  } catch (error) {
    if (!list) throw error;
    log("warn", "The revocation list could not be renewed", { error });
  }
  return list.revoked;
}

export async function refusalNow(certificates: string[], token: string) {
  const revoked = await revokedNow().catch((cause: unknown) => {
    throw new AppError(503, "revocations_unavailable", "暂时无法确认，请稍后重试", { cause });
  });
  try {
    const chain = certificates.map((c) => new X509Certificate(Buffer.from(c, "base64")));
    return refusalOf(chain, token, { revoked, now: new Date() });
  } catch (cause) {
    throw new AppError(400, "invalid_request", "证书格式不正确", { cause });
  }
}
