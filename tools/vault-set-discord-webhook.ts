#!/usr/bin/env bun
// Writes the Discord usage board webhook (`discordUsageWebhook`) into devd's encrypted vault.
//
// The passphrase and the URL go through STDIN (line 1 = passphrase, line 2 = URL): the URL
// carries the webhook token, so it must not sit in argv (visible in `ps`) or in a file.
// The URL is never printed.
//
// LOCK the vault in the dashboard first, then run this, then unlock: an unlocked devd keeps
// its own copy in memory and would overwrite this change on its next vault write; unlocking
// re-reads the file, so no restart is needed.
//
// Usage:
//   { printf '%s\n' "$FRAZE"; printf '%s\n' "$URL"; } | bun tools/vault-set-discord-webhook.ts
//   printf '%s\n' "$FRAZE" | bun tools/vault-set-discord-webhook.ts --clear   # then restart devd
import { createVault } from "../devd/src/vault";

const vaultPath = process.env.DEVD_VAULT ?? "/etc/devd/vault.age";
const clear = process.argv.includes("--clear");

const fail = (m: string): never => { console.error(`✗ ${m}`); process.exit(1); };

const [passphrase = "", url = ""] = (await new Response(Bun.stdin.stream()).text())
  .split("\n").map((l) => l.replace(/\r$/, ""));
if (!passphrase.trim()) fail("expected the passphrase on the first line");
if (!clear && !url.startsWith("https://discord.com/api/webhooks/")) {
  fail("expected a https://discord.com/api/webhooks/… URL on the second line");
}

const vault = createVault(vaultPath);
try { vault.unlock(passphrase); }
catch (e) { fail(`could not unlock the vault: ${(e as Error).message}`); }

vault.update((s) => {
  if (clear) delete s.discordUsageWebhook;
  else s.discordUsageWebhook = url;
});
console.error(clear
  ? `✓ discordUsageWebhook cleared in ${vaultPath} — restart devd (and unlock the vault) to stop the board`
  : `✓ discordUsageWebhook set in ${vaultPath} — now unlock the vault in the dashboard`);
