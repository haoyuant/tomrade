/** What reads as a key or a token, said in a sentence; and ordinary sentences about them that do not. */
import { expect, it } from "vitest";
import { hasSecret } from "@tomradex/domain";

it.each([
  "密码是 hunter2hunter2", "密码：hunter2hunter2", "密码 hunter2hunter2", "口令“hunter2hunter2”", "pwd hunter2hunter2", "The password is `hunter2hunter2`",
  "The password for the db is hunter2hunter2", "password of staging: hunter2hunter2", "password (prod): hunter2hunter2", "Passwords: hunter2hunter2", "password | hunter2hunter2"
])("finds the one in: %s", (text) => expect(hasSecret(text)).toBe(true));

it.each([
  "密钥用AES256加密存储", "token用JWT（RS256）签名", "密码使用bcrypt（cost=12）哈希后存储", "密码长度至少12位（用bcrypt加密）", "令牌有效期24小时（见auth/session.ts）", "口令登录走OAuth2.0流程",
  "Design tokens live in tokens/v2/colors-2024.json", "Password tests: password-reset.test.ts:120", "JWT token (RFC7519) goes in a cookie", "Sign the token RS256/ES256 only",
  "Use token2022-program for new mints", "The token budget is 128k-200k", "Password hashing: PBKDF2-SHA256", "Refresh the token\nTOM-1317 broke it."
])("finds none in: %s", (text) => expect(hasSecret(text)).toBe(false));
