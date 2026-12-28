// UrlFetch consumption meter.
// --- UrlFetch consumption meter ---
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific Time day
// (the Apps Script UrlFetch quota resets at midnight Pacific) in
// Script Properties under urlfetch_count_YYYY-MM-DD, keeping the
// most recent 14 days. Counts are batched in memory and flushed
// to Script Properties only occasionally (see flushUrlFetchCount_),
// so metering does not add a property write to every fetch.
// Metering never breaks the caller: every failure is swallowed,
// and metering itself uses no UrlFetch. It is best-effort and may
// undercount: an execution that fetches fewer than
// URLFETCH_FLUSH_MIN_PENDING_ times drops its pending counts at
// exit instead of paying a Script Properties get+set per
// execution (20,000 single-fetch executions would otherwise add
// roughly 40,000 property operations for metering alone), and a
// flush that cannot take the script lock drops its counts too.
// Read the counts back with action=urlfetch_stats, behind the
// owner authentication or the dedicated URLFETCH_STATS_TOKEN
// script property (stats only: that token unlocks nothing else,
// and while it is unset the token entry fails closed).
const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';
const URLFETCH_COUNT_KEEP_DAYS_ = 14;
const URLFETCH_FLUSH_THRESHOLD_ = 50;
// Entry-point exit and the 10-second interval flush write only
// when at least this many counts are pending (see the best-effort
// note above). The 50-pending flush and the flush before a stats
// read (low frequency) always write, whatever the pending count.
// Flush minimum is 1 (2026-12-28): with a minimum of 20, small
// executions dropped their counts, so recorded totals could not
// explain account-wide UrlFetch quota exhaustion (ai-gas #64).
const URLFETCH_FLUSH_MIN_PENDING_ = 1;
const URLFETCH_FLUSH_INTERVAL_MS_ = 10000;
let urlFetchCleanupDate_ = '';
// Counts accumulate in memory first; Script Properties are written
// only on flush (see flushUrlFetchCount_), so a burst of fetches in
// one execution costs one get+set per day instead of one per fetch.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSince_ = 0;

function urlFetchPacificDate_(now) {
  const date = now || new Date();
  try {
    const formatted = Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to Intl */ }
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to UTC */ }
  return date.toISOString().slice(0, 10);
}

// Writes the in-memory pending counts to Script Properties: one
// get+set per pending day (normally a single day), plus the 14-day
// cleanup at most once per execution. Called when the pending
// total reaches URLFETCH_FLUSH_THRESHOLD_, when a fetch arrives at
// least URLFETCH_FLUSH_INTERVAL_MS_ after the first pending count
// (with minPending = URLFETCH_FLUSH_MIN_PENDING_, so a handful of
// counts is kept in memory instead of written), before
// urlFetchStats_ reads (no minPending: a stats read is low
// frequency, so it always flushes), and from
// flushUrlFetchCountOnExit_ at the exit of the main entry points.
// The get+set runs under LockService.getScriptLock() so concurrent
// executions cannot read the same current value and overwrite each
// other's addition. tryLock waits only briefly: metering must not
// stall the caller, so a flush that cannot take the lock drops
// its pending counts rather than retrying or writing unlocked.
// Where LockService is unavailable (unit tests), the write goes
// ahead unlocked instead of breaking.
function flushUrlFetchCount_(minPending) {
  try {
    if (!urlFetchPendingTotal_) return;
    if (minPending && urlFetchPendingTotal_ < minPending) return;
    const pending = urlFetchPending_;
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
    let lock = null;
    let lockAcquired = false;
    if (typeof LockService !== 'undefined' && LockService
        && typeof LockService.getScriptLock === 'function') {
      try {
        lock = LockService.getScriptLock();
      } catch (err) {
        // Lock service present but failing: drop the counts
        // instead of writing unlocked and risking an overwrite.
        return;
      }
    }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let acquired = false;
        try { acquired = lock.tryLock(500); } catch (err) { acquired = false; }
        if (!acquired) return; // drop pending; never stall the caller
        lockAcquired = true;
      }
      // alreadyHeld: the caller already holds the script lock, so
      // this execution is exclusive already. Do not release a lock
      // this flush did not take (tryLock is a no-op then, and
      // releaseLock would drop the caller's lock early).
    }
    try {
      const props = PropertiesService.getScriptProperties();
      const dates = Object.keys(pending).sort();
      dates.forEach((date) => {
        const key = URLFETCH_COUNT_PREFIX_ + date;
        const current = parseInt(props.getProperty(key), 10);
        props.setProperty(key, String((Number.isFinite(current) ? current : 0) + pending[date]));
      });
      const today = dates[dates.length - 1];
      if (urlFetchCleanupDate_ !== today) {
        urlFetchCleanupDate_ = today;
        const cutoff = new Date(today + 'T00:00:00Z');
        cutoff.setUTCDate(cutoff.getUTCDate() - (URLFETCH_COUNT_KEEP_DAYS_ - 1));
        const cutoffKey = URLFETCH_COUNT_PREFIX_ + cutoff.toISOString().slice(0, 10);
        const all = props.getProperties ? props.getProperties() : {};
        Object.keys(all || {}).forEach((k) => {
          if (/^urlfetch_count_\d{4}-\d{2}-\d{2}$/.test(k) && k < cutoffKey) {
            try { props.deleteProperty(k); } catch (err) { /* ignore */ }
          }
        });
      }
    } finally {
      if (lockAcquired) {
        try { lock.releaseLock(); } catch (err) { /* ignore */ }
      }
    }
  } catch (err) { /* metering must never break the caller */ }
}

// Entry-point exit flush: write only when at least
// URLFETCH_FLUSH_MIN_PENDING_ counts are pending; below that, drop
// them. Best-effort undercount, on purpose: most executions fetch
// once or twice, and a Properties get+set for each of those would
// cost about two property operations per fetch metered.
function flushUrlFetchCountOnExit_() {
  try {
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_) {
      flushUrlFetchCount_();
      return;
    }
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
  } catch (err) { /* metering must never break the caller */ }
}

function recordUrlFetch_(count) {
  try {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    if (urlFetchPendingTotal_ > 0 && urlFetchPendingSince_
        && now - urlFetchPendingSince_ >= URLFETCH_FLUSH_INTERVAL_MS_) {
      // Interval flush, but only once enough counts are pending;
      // below that they stay in memory and keep accumulating.
      flushUrlFetchCount_(URLFETCH_FLUSH_MIN_PENDING_);
    }
    const today = urlFetchPacificDate_();
    if (!urlFetchPendingTotal_) urlFetchPendingSince_ = now;
    urlFetchPending_[today] = (urlFetchPending_[today] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_THRESHOLD_) {
      flushUrlFetchCount_();
    }
  } catch (err) { /* metering must never break the caller */ }
}

function meteredFetch_(url, params) {
  recordUrlFetch_(1);
  return params === undefined ? UrlFetchApp.fetch(url) : UrlFetchApp.fetch(url, params);
}

function meteredFetchAll_(requests) {
  recordUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}

function urlFetchStats_() {
  flushUrlFetchCount_();
  const counts = {};
  try {
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties ? props.getProperties() : {};
    Object.keys(all || {}).sort().forEach((k) => {
      const match = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!match) return;
      const value = parseInt(all[k], 10);
      counts[match[1]] = Number.isFinite(value) ? value : 0;
    });
  } catch (err) { /* return whatever was collected */ }
  return { ok: true, counts };
}


// Constant-time check of the dedicated stats token, mirroring
// statusboard-gas: unset/empty property, a non-string or
// wrong-length candidate, and any mismatch all fail closed.
function urlFetchStatsTokenMatches_(provided) {
  const expected = PropertiesService.getScriptProperties()
    .getProperty('URLFETCH_STATS_TOKEN');
  if (typeof provided !== 'string' || typeof expected !== 'string'
    || !expected || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export { meteredFetch_, meteredFetchAll_, recordUrlFetch_, urlFetchPacificDate_, urlFetchStats_, flushUrlFetchCount_, flushUrlFetchCountOnExit_, urlFetchStatsTokenMatches_ };
