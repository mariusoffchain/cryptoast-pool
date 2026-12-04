// Hardware watchdog for the Umbrel during the live.
//
// The machine froze once without any trace (2026-12-04): nothing could restart it but a power cycle.
// This process keeps the hardware watchdog of the motherboard (/dev/watchdog, 30 s) fed while the pool
// answers. The board resets the machine by itself when:
//   - the whole system is stuck (this process no longer runs, so nothing feeds the watchdog), or
//   - the pool API has not answered for UNHEALTHY_SECONDS (feeding is stopped on purpose).
// After the reset, Docker restarts the pool, the tunnel and this container (restart: unless-stopped).
//
// Safety:
//   - armed only after the pool has answered once since this container started;
//   - a clean stop (docker compose stop/down, SIGTERM) disarms the watchdog;
//   - after MAX_RESETS deliberate resets within one hour it only observes, to avoid a reboot loop;
//   - WATCHDOG_ARMED=0 makes it observe and log without ever opening the device.
const fs = require('fs');

const DEVICE = process.env.WATCHDOG_DEVICE || '/dev/watchdog';
const HEALTH_URL = process.env.WATCHDOG_HEALTH_URL || 'http://127.0.0.1:2299/api/reward/health';
const FEED_MS = Number(process.env.WATCHDOG_FEED_MS || 5000);
const CHECK_MS = Number(process.env.WATCHDOG_CHECK_MS || 10000);
const UNHEALTHY_SECONDS = Number(process.env.WATCHDOG_UNHEALTHY_SECONDS || 150);
const MAX_RESETS = Number(process.env.WATCHDOG_MAX_RESETS || 3);
const STATE_FILE = process.env.WATCHDOG_STATE_FILE || '/state/resets.log';
const ARMED = process.env.WATCHDOG_ARMED !== '0';

let fd = null;
let feeding = false;
let lastHealthyAt = 0;
let stopping = false;
let refused = false;

const log = msg => console.log(new Date().toISOString() + ' ' + msg);

function recentResets() {
  try {
    const hourAgo = Date.now() - 3600_000;
    return fs.readFileSync(STATE_FILE, 'utf8').split('\n').filter(l => Number(l) > hourAgo).length;
  } catch {
    return 0;
  }
}

function arm() {
  if (fd !== null || !ARMED) return;
  if (recentResets() >= MAX_RESETS) {
    if (!refused) log(`not arming: ${MAX_RESETS} resets already triggered within one hour, observing only`);
    refused = true;
    return;
  }
  refused = false;
  try {
    fd = fs.openSync(DEVICE, 'w');
    feeding = true;
    log('armed: ' + DEVICE);
  } catch (e) {
    log('cannot open ' + DEVICE + ': ' + e.message);
  }
}

function feed() {
  if (fd === null || !feeding) return;
  try {
    fs.writeSync(fd, '.');
  } catch (e) {
    log('feed failed: ' + e.message);
  }
}

function disarm() {
  if (fd === null) return;
  try {
    // "V" is the magic character: the driver stops the countdown when the device is closed after it
    fs.writeSync(fd, 'V');
    fs.closeSync(fd);
    log('disarmed');
  } catch (e) {
    log('disarm failed: ' + e.message);
  }
  fd = null;
  feeding = false;
}

async function healthy() {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function check() {
  if (stopping) return;
  if (await healthy()) {
    if (!lastHealthyAt) log('pool answers');
    lastHealthyAt = Date.now();
    if (fd !== null && !feeding) {
      feeding = true;
      log('pool answers again: feeding resumed');
    }
    arm();
    return;
  }
  if (!lastHealthyAt) return; // never healthy since the start: nothing is armed
  const down = Math.round((Date.now() - lastHealthyAt) / 1000);
  log(`pool does not answer (${down} s)`);
  if (down >= UNHEALTHY_SECONDS && feeding) {
    try {
      fs.appendFileSync(STATE_FILE, Date.now() + '\n');
    } catch (e) {
      log('cannot write ' + STATE_FILE + ': ' + e.message);
    }
    feeding = false;
    log('pool down for too long: feeding stopped, the board resets the machine within 30 s');
  }
}

function stop(signal) {
  stopping = true;
  log('received ' + signal);
  disarm();
  process.exit(0);
}

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
// a bug here must never stop the feeding by accident
process.on('uncaughtException', e => log('uncaught: ' + e.message));
process.on('unhandledRejection', e => log('unhandled: ' + (e && e.message)));

log(`started (armed=${ARMED}, reset after ${UNHEALTHY_SECONDS} s without answer, ${recentResets()} resets in the last hour)`);
setInterval(feed, FEED_MS);
setInterval(() => check().catch(e => log('check failed: ' + e.message)), CHECK_MS);
check().catch(e => log('check failed: ' + e.message));
