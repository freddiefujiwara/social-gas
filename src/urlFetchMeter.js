// UrlFetch consumption meter.
// --- UrlFetch consumption meter ---
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific Time day
// (the Apps Script UrlFetch quota resets at midnight Pacific) in
// Script Properties under urlfetch_count_YYYY-MM-DD, keeping the
// most recent 14 days. Counts are batched in memory and flushed
// to Script Properties only occasionally (see flushUrlFetchCount_),
// so metering does not add a property write to every fetch.
// Metering never breaks the caller: every failure is swallowed,
// and metering itself uses no UrlFetch.
// Read the counts back with action=urlfetch_stats.
const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';
const URLFETCH_COUNT_KEEP_DAYS_ = 14;
const URLFETCH_FLUSH_THRESHOLD_ = 50;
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
// cleanup at most once per execution. Called when the pending total
// reaches URLFETCH_FLUSH_THRESHOLD_, when a fetch arrives at least
// URLFETCH_FLUSH_INTERVAL_MS_ after the first pending count, before
// urlFetchStats_ reads, and at the exit of the main entry points.
// A failed flush drops the pending counts rather than retrying:
// metering is an approximation against the quota, never worth
// breaking or slowing the caller for.
function flushUrlFetchCount_() {
  try {
    if (!urlFetchPendingTotal_) return;
    const pending = urlFetchPending_;
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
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
  } catch (err) { /* metering must never break the caller */ }
}

function recordUrlFetch_(count) {
  try {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    if (urlFetchPendingTotal_ > 0 && urlFetchPendingSince_
        && now - urlFetchPendingSince_ >= URLFETCH_FLUSH_INTERVAL_MS_) {
      flushUrlFetchCount_();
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


export { meteredFetch_, meteredFetchAll_, recordUrlFetch_, urlFetchPacificDate_, urlFetchStats_, flushUrlFetchCount_ };
