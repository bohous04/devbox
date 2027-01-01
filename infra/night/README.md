# The night

`night-conductor` runs everything that changes a server at night, one thing after another, from 2:00:

1. the backups in the order of the plan, each followed by a check that it is good and from tonight;
2. if all of them are good, the updates that were queued during the day, each followed by a check of the service;
3. if no update failed, a restart of the servers that need one, see [Restarts](#restarts). Off until the plan has a line for it.

When an update fails, it goes back where there is a way back, and the rest waits for the next night. Nothing starts that could not
end by 6:00. An update that is not ready (somebody still works) is asked again every 5 minutes. Only a service that is still broken
after the way back wakes the owner; everything else is one message at 7:30.

It decides *when*. *What* to update is decided by whoever calls `night-conductor queue NAME [ARG…]`.

## Is the night taken?

For night shifts, batches for a language model and anything else that is heavy: ask first, and end before 2:00.

```bash
night-window 90    # exit 0: free for at least 90 minutes; exit 1: taken, says until when
```

2:00 to 5:00 is always taken, until the conductor says it is done; it can go on until 6:00. The conductor writes the file
`night-window` (`taken|free EPOCH`) into every folder that matches a line of `/etc/night/signals`; in an Orca project it is
`/run/orca-host/night-window`. The script `night-window` needs only that file.

## Files in `/etc/night`

| File | Lines |
| --- | --- |
| `plan` | `backup\|update\|restart\|restart-here NAME MAX_MINUTES`, in the order they run |
| `restart`, `restart-idle` | on every server that may restart: when it may, and a program that fails while something must not be cut off |
| `jobs.d/NAME` | a program, see below |
| `reasons` | `wake\|morning`, reason, title, text, separated by tabs; the only place that decides what may wake somebody |
| `watch` | what `night-watch` looks at every 2 minutes, see its header |
| `signals` | folders for `night-window` |
| `env` | `DEVD_URL=…` and, when the keys are elsewhere, `NIGHT_KEYS=…` |
| `rehearsal`, `rehearsal-args` | steps of the monthly rehearsal and the project it restores |

A job gets an action and the arguments from the queue: `run`, `health`, and for updates `ready` (75 = not now) and `back` (64 = there is
no way back). After a timeout `back` is not called, because the update may still be
changing things; if the service answers, that is `update-unclear`, and the window stays taken until 6:00.

An update that ended halfway (a crash, a reboot) wakes the owner once and the next night only backs up. Whoever looked after it runs
`night-conductor resolved NAME`, which ends the alarm and frees the night. `night-watch` needs the line `beat - 1 run night-conductor stuck`.

## Restarts

An installed kernel works only after a restart. Each server has its own line in the plan, and without the line it never restarts:

```
restart server-web 15        # another server; the conductor waits for it
restart-here server-home 20  # the server of the conductor, always the very last
```

The jobs are `night-restart`, which is also installed on the other server, behind its forced command:

```bash
ON='ssh -n … web restart' exec /usr/local/sbin/night-restart "$@"   # jobs.d/server-web
exec /usr/local/sbin/night-restart "$@"                             # jobs.d/server-home
```

Each server sets `AFTER=05:00 UNTIL=05:45 DAYS=28` in `/etc/night/restart`: the hours, and how long it has to run before the next
restart. `night-conductor queue NAME` allows one before those days are over, `cancel` takes that back. `restart-idle` exits with 0 only
when nothing runs that a restart would hurt (a backup, a deployment, a working agent). Without these two files nothing restarts. It is
asked every 5 minutes; also while packages are being installed or the newest kernel is not complete it does not restart.

Before a restart `night-restart` writes down the containers, enabled units, Incus instances and websites that work, and afterwards all of
them have to work again. What is missing is in `/var/lib/night/restart/missing`. Containers without a restart policy are checked only
through their unit. MAX_MINUTES is the time for the restart and again for the check; give another server at least 12.

| What happened | Reason |
| --- | --- |
| another server is back | `restart-done`, morning |
| no quiet moment, it refused, or it could not be asked | `restart-waiting`, morning |
| something other than a website is missing, or anything on this server | `restart-incomplete`, morning |
| another server or its websites did not come back | `update-broken`, wakes |
| this server is back with everything | only the journal and devd's message about the vault |

The first three have to be in `reasons`. The night ends with the restart of its own server; `night-conductor stuck`, which `night-watch`
runs every 2 minutes, finishes the check after the start. A restart locks devd's vault. devd tells the owner at 7:30, once, and until then
`devd-watch` does not report the lock as an outage; both read `/var/lib/night/restart/quiet-until`.

To switch a restart off, delete its line in the plan. `shutdown -c` stops one in its last minute; for another server the conductor then
still waits for the new start and raises `update-broken` after MAX_MINUTES, so stop `night-conductor.service` first.

## The alarm

`night-alarm raise REASON [DETAIL]` sends a Pushover message with priority 2, which repeats every minute until it is acknowledged in the
app; `night-watch` sends it again when Pushover stops after 50 times, or when it could not be sent. The text comes only from `reasons`.
The keys are in `/etc/devd/watch.env` (`PUSHOVER_TOKEN`, `PUSHOVER_USER`; another file with `NIGHT_KEYS`). On an iPhone, turn on Critical
Alerts for emergency priority in Pushover's settings, otherwise silent mode and Focus mute it.

When Pushover does not take an alarm, it goes once through devd's notifications (`DEVD_URL`) and says so.

Install `night-alarm` and `night-watch` on a second server too: each watches the other one, and `beat` lines tell it that this one lives.
A `beat` line can also call a service outside, for the case that both are dead.

## The monthly rehearsal

`night-rehearsal` restores an Orca project from the newest offsite archive next to the live one, runs the other steps in `rehearsal`,
breaks an update of a throwaway container to try the way back, and sends a test alarm between 9:00 and 20:00 that has to be
confirmed. A step has to say how old the copy is and how much was in it; its exit code alone is not believed. The result is one message
through devd.

## Switch it on

Install the scripts into `/usr/local/sbin`, `rehearsal.d` into `/usr/local/lib/night/`, the units into `/etc/systemd/system`, write the
files above, and only then:

```bash
systemctl enable --now night-conductor.timer night-watch.timer night-morning.timer night-rehearsal.timer
systemctl disable --now devbox-backup.timer
```

The new schedule comes first, so that there is no moment without a backup. Back: `touch
/var/lib/systemd/timers/stamp-devbox-backup.timer`, then enable the old timer, then disable the new ones. Without the fresh stamp
systemd would catch up on the backup at once; the same goes for any other timer that you move to another hour. Tests: `bun test infra/night` (Linux).
