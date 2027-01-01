/** What reads as a key or a token, said in a sentence; and ordinary sentences about them that do not. */
import { expect, it } from "vitest";
import { hasSecret } from "@tomradex/domain";

it.each([
  "密码是 hunter2hunter2", "密码：hunter2hunter2", "密码 hunter2hunter2", "口令“hunter2hunter2”", "pwd hunter2hunter2", "The password is `hunter2hunter2`",
  "The password for the db is hunter2hunter2", "password of staging: hunter2hunter2", "password (prod): hunter2hunter2", "Passwords: hunter2hunter2", "password | hunter2hunter2",
  "password is PS5hunter2024", "token is sha256~Qw3rTy9kLmN0pQ2sV5", "the password is es4Tr9k2LmQ8", "token 是 rs9Tk2mQp7x", "密钥：aes9Kq2LmZ7xx",
  "password is correct-horse-battery-4821", "password is MyDog.2024", "The AWS secret is wJalrXUtnFEMI/K7MD3NG/bPxRfiCY",
  "password is prod-2024", "My token is abc-def-123456", "口令：Zhang.1988", "数据库密码: Winter_2026", "密码：Tomrade/2024x", "密码为：hunter2hunter2", "密码是 Tr0ub4dor(3)x",
  "The password is hunter22.prod", "password is 12345678a", "password\nhunter2hunter2"
])("finds the one in: %s", (text) => expect(hasSecret(text)).toBe(true));

it.each([
  "密钥用AES256加密存储", "token用JWT（RS256）签名", "密码使用bcrypt（cost=12）哈希后存储", "密码长度至少12位（用bcrypt加密）", "令牌有效期24小时（见auth/session.ts）", "口令登录走OAuth2.0流程",
  "Design tokens live in tokens/v2/colors-2024.json", "Password tests: password-reset.test.ts:120", "JWT token (RFC7519) goes in a cookie", "Sign the token RS256/ES256 only",
  "Use token2022-program for new mints", "The token budget is 128k-200k", "Password hashing: PBKDF2-SHA256", "Tokens: 128k-200k", "API keys: docs/keys-2024.md", "The secret is AES-256-GCM", "password is hashed with argon2id-v19", "Encrypt the secret with AES-256-GCM", "The secret name is db-prod-2024-eu1", "token count is gpt4-32k-0613",
  "The token is checked in packages/Auth/src/TokenStore/v2", "See API keys: docs/Setup/Keys-2024/Overview", "Refresh the token\nTOM-1317 broke it."
])("finds none in: %s", (text) => expect(hasSecret(text)).toBe(false));
