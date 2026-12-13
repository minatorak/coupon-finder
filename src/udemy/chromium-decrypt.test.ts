import { describe, expect, test } from "bun:test";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { decryptChromiumCookieValue } from "./chromium-decrypt";

const AES_CBC_IV = Buffer.alloc(16, 0x20);

function encryptAesCbcV10(plaintext: string, password: string): Buffer {
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, AES_CBC_IV);
  return Buffer.concat([
    Buffer.from("v10"),
    cipher.update(Buffer.from(plaintext)),
    cipher.final(),
  ]);
}

// Opera stores "v10" + random 16-byte header + per-cookie IV + ciphertext.
function encryptOperaStyleV10(plaintext: string, password: string): Buffer {
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const header = Buffer.alloc(16, 0x5a);
  const iv = Buffer.alloc(16, 0x42);
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([
    Buffer.from("v10"),
    header,
    iv,
    cipher.update(Buffer.from(plaintext)),
    cipher.final(),
  ]);
}

describe("decryptChromiumCookieValue", () => {
  test("decrypts a macOS-style v10 AES-CBC cookie blob", () => {
    const blob = encryptAesCbcV10("secret-token", "test-password");
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "darwin",
        "test-password",
      ),
    ).toBe("secret-token");
  });

  test("decrypts multi-block v10 payloads", () => {
    const plaintext = "a".repeat(64);
    const blob = encryptAesCbcV10(plaintext, "test-password");
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "chrome",
        "darwin",
        "test-password",
      ),
    ).toBe(plaintext);
  });

  test("decrypts Opera-style v10 blobs with a stored per-cookie IV", () => {
    const blob = encryptOperaStyleV10("\"quoted+token/==\"", "test-password");
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "darwin",
        "test-password",
      ),
    ).toBe("\"quoted+token/==\"");
  });

  test("decrypts an Opera-style blob whose standard layout would decrypt to garbage", () => {
    // The standard v10 read of an Opera blob succeeds cryptographically but
    // yields non-printable padding blocks; the printable check must reject it.
    const blob = encryptOperaStyleV10("clean-value", "test-password");
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "darwin",
        "test-password",
      ),
    ).toBe("clean-value");
  });

  test("throws a descriptive error when no scheme decrypts cleanly", () => {
    const blob = encryptAesCbcV10("secret", "right-password");
    // Corrupt one ciphertext byte so both candidates fail validation.
    blob[blob.length - 1] ^= 0xff;
    expect(() =>
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "darwin",
        "right-password",
      ),
    ).toThrow(/failed to decrypt/);
  });

  test("treats blobs without a v10/v11 prefix as raw bytes", () => {
    const raw = Buffer.from("plain-value");
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(raw),
        "brave",
        "darwin",
        "test-password",
      ),
    ).toBe("plain-value");
  });

  test("decrypts a Linux v11 AES-256-GCM cookie blob", () => {
    const linuxKey = pbkdf2Sync("test-password", "saltysalt", 1, 32, "sha1");
    const nonce = Buffer.alloc(12, 0xab);
    const cipher = createCipheriv("aes-256-gcm", linuxKey, nonce);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from("gcm-token")),
      cipher.final(),
    ]);
    const blob = Buffer.concat([
      Buffer.from("v11"),
      nonce,
      ciphertext,
      cipher.getAuthTag(),
    ]);
    expect(
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "linux",
        "test-password",
      ),
    ).toBe("gcm-token");
  });

  test("rejects a Linux v11 blob with a tampered auth tag", () => {
    const linuxKey = pbkdf2Sync("test-password", "saltysalt", 1, 32, "sha1");
    const nonce = Buffer.alloc(12, 0xab);
    const cipher = createCipheriv("aes-256-gcm", linuxKey, nonce);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from("gcm-token")),
      cipher.final(),
    ]);
    const blob = Buffer.concat([
      Buffer.from("v11"),
      nonce,
      ciphertext,
      cipher.getAuthTag(),
    ]);
    blob[blob.length - 1] ^= 0xff;
    expect(() =>
      decryptChromiumCookieValue(
        new Uint8Array(blob),
        "opera",
        "linux",
        "test-password",
      ),
    ).toThrow();
  });
});
