import { execFileSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";

export type ChromiumBrowser = "chrome" | "brave" | "opera";

// Chromium derives cookie decryption keys from a per-browser "Safe Storage"
// secret with PBKDF2-HMAC-SHA1 over the fixed salt "saltysalt".
const PBKDF2_SALT = "saltysalt";
const MACOS_PBKDF2_ITERATIONS = 1003;
const LINUX_PBKDF2_ITERATIONS = 1;
// Standard Chromium pads the AES-CBC IV with ASCII spaces instead of zeroes.
const AES_CBC_IV = Buffer.alloc(16, 0x20);
// Opera prefixes v10 blobs with 16 random bytes and stores a per-cookie IV
// before the ciphertext: "v10" + header(16) + iv(16) + ciphertext.
const OPERA_HEADER_AND_IV_LENGTH = 32;

const MACOS_KEYCHAIN_SERVICES = {
  chrome: "Chrome Safe Storage",
  brave: "Brave Safe Storage",
  opera: "Opera Safe Storage",
} satisfies Record<ChromiumBrowser, string>;

const LINUX_KEYRING_APPLICATIONS = {
  chrome: "chrome",
  brave: "brave",
  opera: "opera",
} satisfies Record<ChromiumBrowser, string>;

function macOsSafeStoragePassword(browser: ChromiumBrowser): string {
  const password = execFileSync(
    "security",
    ["find-generic-password", "-w", "-s", MACOS_KEYCHAIN_SERVICES[browser]],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
  if (!password) {
    throw new Error(`empty ${MACOS_KEYCHAIN_SERVICES[browser]} keychain entry`);
  }
  return password;
}

function linuxSafeStoragePassword(browser: ChromiumBrowser): string {
  try {
    const password = execFileSync(
      "secret-tool",
      ["lookup", "application", LINUX_KEYRING_APPLICATIONS[browser]],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (password) return password;
  } catch {
    // secret-tool may be missing or the keyring may be locked; fall through.
  }
  // Chromium encrypts with "peanuts" when no keyring password was set.
  return "peanuts";
}

function windowsDpapiDecrypt(encrypted: Uint8Array): string {
  const base64 = Buffer.from(encrypted).toString("base64");
  const script = [
    "Add-Type -AssemblyName System.Security",
    `$data=[Convert]::FromBase64String('${base64}')`,
    "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Convert]::ToBase64String($plain)",
  ].join(";");
  const stdout = execFileSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
  return Buffer.from(stdout, "base64").toString("utf8");
}

function safeStoragePassword(
  browser: ChromiumBrowser,
  platform: NodeJS.Platform,
): string {
  if (platform === "darwin") return macOsSafeStoragePassword(browser);
  if (platform === "linux") return linuxSafeStoragePassword(browser);
  throw new Error(`unsupported platform for ${browser} cookie decryption`);
}

function deriveAesKey(
  password: string,
  platform: NodeJS.Platform,
  length: number,
): Buffer {
  return pbkdf2Sync(
    password,
    PBKDF2_SALT,
    platform === "darwin" ? MACOS_PBKDF2_ITERATIONS : LINUX_PBKDF2_ITERATIONS,
    length,
    "sha1",
  );
}

function decryptAesCbc(
  ciphertext: Uint8Array,
  key: Buffer,
  iv: Uint8Array,
): Buffer {
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  // decipher.final() removes the PKCS#7 padding.
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function decryptAesGcmV11Linux(
  body: Uint8Array,
  password: string,
  platform: NodeJS.Platform,
): Buffer {
  const key = deriveAesKey(password, platform, 32);
  const nonce = body.subarray(0, 12);
  const authTag = body.subarray(body.length - 16);
  const ciphertext = body.subarray(12, body.length - 16);
  if (authTag.length !== 16) {
    throw new Error("unexpected AES-GCM auth tag length");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, nonce); // nosemgrep: javascript.node-crypto.security.gcm-no-tag-length.gcm-no-tag-length
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function isPrintableAscii(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  for (const byte of bytes) {
    if (byte < 0x20 || byte > 0x7e) return false;
  }
  return true;
}

export function decryptChromiumCookieValue(
  encrypted: Uint8Array,
  browser: ChromiumBrowser,
  platform: NodeJS.Platform = process.platform,
  password?: string,
): string {
  if (platform === "win32") {
    const windowsPrefix = Buffer.from(encrypted.slice(0, 3)).toString("ascii");
    if (windowsPrefix === "v20") {
      throw new Error(
        `${browser} cookie uses Windows app-bound encryption (v20), which cannot be decrypted; use Firefox or the managed Chromium browser instead`,
      );
    }
    return windowsDpapiDecrypt(encrypted);
  }

  const prefix = Buffer.from(encrypted.slice(0, 3)).toString("ascii");
  if (prefix !== "v10" && prefix !== "v11") {
    // No known encryption prefix: the bytes are the raw cookie value.
    return Buffer.from(encrypted).toString("utf8");
  }

  let resolvedPassword: string | undefined = password;
  try {
    resolvedPassword ??= safeStoragePassword(browser, platform);
  } catch (error) {
    throw new Error(
      `could not read the ${browser} safe storage key needed to decrypt cookies (${
        error instanceof Error ? error.message : String(error)
      }); approve the keychain prompt and try again`,
    );
  }
  const safeStorage = resolvedPassword;

  const body = encrypted.subarray(3);
  const attempts: Array<() => Buffer> = [];

  if (prefix === "v11" && platform === "linux") {
    attempts.push(() => decryptAesGcmV11Linux(body, safeStorage, platform));
  } else {
    // Standard Chromium: fixed space IV over the whole body.
    const standardKey = deriveAesKey(safeStorage, platform, 16);
    attempts.push(() => decryptAesCbc(body, standardKey, AES_CBC_IV));
    // Opera variant: 16-byte random header plus a stored per-cookie IV.
    if (body.length > OPERA_HEADER_AND_IV_LENGTH) {
      const storedIv = body.subarray(16, 32);
      const ciphertext = body.subarray(OPERA_HEADER_AND_IV_LENGTH);
      attempts.push(() => decryptAesCbc(ciphertext, standardKey, storedIv));
    }
  }

  for (const attempt of attempts) {
    try {
      const plaintext = attempt();
      if (isPrintableAscii(plaintext)) {
        return plaintext.toString("utf8");
      }
    } catch {
      // Wrong layout or key; try the next candidate.
    }
  }

  throw new Error(
    `failed to decrypt ${browser} cookies with any known scheme; the ${browser} safe storage key may have changed — log in to Udemy again and retry`,
  );
}
