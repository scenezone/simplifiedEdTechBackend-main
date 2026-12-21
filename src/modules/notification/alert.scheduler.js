// Hourly background pass (decision #11): plan renewals/expiry + time-based alerts, so users get
// them even if they never open the app. Started once per process from server.js after DB connect.
// Disable with ALERT_SCHEDULER=off (tests set NODE_ENV=test, which also skips it).
const HOUR_MS = 60 * 60 * 1000;
// "Your class code is ready" fires ~15 min before start, so it needs a finer tick than the hourly pass.
const CODE_TICK_MS = 5 * 60 * 1000;

let timer = null;
let codeTimer = null;
let running = false;

async function runOnce(now = new Date()) {
  if (running) return { skipped: true };
  running = true;
  const started = Date.now();
  try {
    const subscriptionService = require('../subscription/subscription.service');
    const notificationService = require('./notification.service');
    const renewals = await subscriptionService.runRenewals(now).catch((err) => {
      console.error('[scheduler] renewals failed:', err.message);
      return null;
    });
    const alerts = await notificationService.runScheduledAlerts(now).catch((err) => {
      console.error('[scheduler] alerts failed:', err.message);
      return null;
    });
    const recordings = await require('../booking/booking.service')
      .pullCloudRecordings()
      .catch((err) => {
        console.error('[scheduler] recordings failed:', err.message);
        return null;
      });
    return { renewals, alerts, recordings, ms: Date.now() - started };
  } finally {
    running = false;
  }
}

function start({ intervalMs = HOUR_MS, firstRunMs = 60 * 1000 } = {}) {
  if (timer) return false; // already started in this process
  if (process.env.ALERT_SCHEDULER === 'off' || process.env.NODE_ENV === 'test') return false;
  const tick = () =>
    runOnce()
      .then((r) => {
        if (r && !r.skipped) {
          console.log(
            `[scheduler] renewals ${JSON.stringify(r.renewals)} · alerts ${JSON.stringify(r.alerts)} · ${r.ms}ms`
          );
        }
      })
      .catch((err) => console.error('[scheduler] run failed:', err.message));
  const first = setTimeout(tick, firstRunMs);
  first.unref?.();
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  codeTimer = setInterval(() => {
    require('../booking/classProof.service')
      .sendDueCodeNotifications()
      .catch((err) => console.error('[scheduler] class codes failed:', err.message));
  }, CODE_TICK_MS);
  codeTimer.unref?.();
  return true;
}

function stop() {
  if (timer) clearInterval(timer);
  if (codeTimer) clearInterval(codeTimer);
  timer = null;
  codeTimer = null;
}

module.exports = { start, stop, runOnce };
