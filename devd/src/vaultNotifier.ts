// Notifications about a locked/unlocked vault — devd sends them itself via `notify()`,
// so in the app they arrive with the target "vault" (a tap opens the unlock). This used to be done by
// devd-watch directly via Pushover; the APNs channel, however, does not depend on the vault (see index.ts),
// so devd can also report its own locking.
//
// One "lock episode" = at most one notification about locking (plus one reminder) and one about unlocking.
// After startup we wait VAULT_LOCK_GRACE_MS: a deploy with a quick manual unlock should not
// make the phone ring needlessly. A manual lock (POST /api/vault/lock) is a deliberate step,
// it is reported immediately.
//
// A vault still locked an hour after the startup message is reported once more, and then never again in that episode.
import type { NotifyFn } from "./agentEvents";

export const VAULT_LOCK_GRACE_MS = 30_000;
export const VAULT_REMIND_MS = 3600_000;

export interface VaultNotifierDeps {
  isLocked: () => boolean;
  notify: NotifyFn;
  /** Injected timers — tests run on fake clocks. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface VaultNotifier {
  /** After devd startup: a locked vault is reported if it stays locked even after the grace period. */
  start(): void;
  /** Z hooku onUnlock. */
  unlocked(): void;
  /** From the onLock hook (manual lock) — a new episode, reported immediately. */
  locked(): void;
}

export function createVaultNotifier(d: VaultNotifierDeps): VaultNotifier {
  const setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  // Was a lock notification sent in this episode? Only then does reporting the unlock make sense.
  let notified = false;

  const cancel = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const tell = () => d.notify("Trezor je zamčený", "Odemkni ho v Hubu. Do té doby agenti nedostanou klíče ani hesla.",
    { target: { kind: "vault" }, blocked: true, sound: true });
  const sendLocked = () => {
    if (notified) return;
    notified = true;
    tell();
  };

  return {
    start() {
      if (!d.isLocked()) return;
      cancel();
      timer = setTimer(() => {
        timer = null;
        if (!d.isLocked()) return;
        sendLocked();
        timer = setTimer(() => { timer = null; if (d.isLocked()) tell(); }, VAULT_REMIND_MS);
      }, VAULT_LOCK_GRACE_MS);
    },
    unlocked() {
      cancel();
      if (!notified) return;
      notified = false;
      d.notify("Trezor je odemčený", "Agenti zase dostávají klíče a hesla.", { target: { kind: "vault" } });
    },
    locked() {
      cancel();
      sendLocked();
    },
  };
}
