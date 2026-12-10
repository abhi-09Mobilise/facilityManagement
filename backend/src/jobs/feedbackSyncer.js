// Feedback -> Embassy resend sweeper.
//
// Ratings are pushed to Embassy the moment they are saved (utils/feedbackWebhook
// notify()). This job catches what that missed: Embassy was down, the server
// restarted mid-send, or the user changed their rating. Every
// FEEDBACK_SYNC_SWEEP_MS (default 10 min) it resends rows that are unsynced,
// stale or failed, up to a small batch. Same thing is reachable on demand at
// POST /api/cron/sync-feedback.
//
// Does nothing when EMBASSY_API_URL is not configured.

const feedbackWebhook = require('../utils/feedbackWebhook');

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
let timer = null;
let running = false;

async function sweepOnce() {
  if (running) return { skipped: true, reason: 'already running' };
  running = true;
  try {
    const r = await feedbackWebhook.sweepOnce();
    if (!r.skipped && (r.sent || r.failed)) console.log('[feedbackSyncer] sent=' + r.sent + ' failed=' + r.failed);
    return r;
  } catch (err) {
    console.error('[feedbackSyncer] sweep error:', err && err.message);
    return { error: err && err.message };
  } finally {
    running = false;
  }
}

function start(intervalMs) {
  const every = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_INTERVAL_MS;
  if (timer) clearInterval(timer);
  timer = setInterval(sweepOnce, every);
  if (timer.unref) timer.unref();
  console.log('[feedbackSyncer] started (every ' + Math.round(every / 1000) + 's)');
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { start, stop, sweepOnce };
