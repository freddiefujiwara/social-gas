// StatusBoard summary (action=statusboard_summary): a small
// read-only aggregate for the StatusBoard widget, computed
// from this project's own history spreadsheet only. No
// platform API is called and nothing is written.
//
//   GET /exec?action=statusboard_summary&token=...
//   -> { ok: true, followers, followersDelta, newComments,
//        reactions, reactionsBySns, commentsBySns, asOf }
//
// The token must match the Script Property STATUSBOARD_TOKEN
// (the dedicated-token pattern of COMMENTS_RSS_TOKEN /
// SMOKE_RECORD_TOKEN, but a token of its own so this surface
// can be revoked without touching the feeds). While the
// property is unset every request is refused, so deploying
// this code alone exposes nothing. An authentication failure
// answers exactly { ok: false } — no status, no reason, no
// figures.
//
// Definitions (the reaction window is the trailing 24 hours
// ending at request time, so rows a fast reactions-only
// collection stored after the newest account row still count;
// followers stay anchored to asOf / the 06:00 slot):
//   asOf: collected_at of the newest complete "account" row,
//     as ISO 8601 in +09:00. A row is complete when
//     total_followers, ig_followers, threads_followers,
//     youtube_subscribers and x_followers are all numbers —
//     the same completeness rule perf_rss applies, so a
//     partial row left by a failed collection (its total sums
//     only the channels that answered) never becomes the
//     snapshot or the baseline. TikTok is not part of the
//     check, mirroring perf_rss: rows predating its columns
//     legitimately lack it.
//   followers: that row's total_followers (main Instagram +
//     Threads + YouTube + X + TikTok, as stored).
//   followersDelta: the /social headline KPI definition —
//     the morning (06:00 JST) snapshot total minus the same
//     snapshot 24 hours earlier, exactly the 前日比 the
//     perf_rss morning item prints. It is anchored to the
//     06:00 slot, not to asOf, so it does not drift during
//     the day (the trailing-24h version disagreed with
//     /social by design). Null when either snapshot is
//     missing.
//   newComments: ig_comments + threads_replies rows posted
//     inside the window. The owner's own Instagram replies
//     are excluded by username (Threads replies already drop
//     the owner's at collection time), so the count is
//     comments to notice, not conversation the owner took
//     part in.
//   reactionsBySns: the same count split by platform —
//     { x, instagram, threads } — for the widget's per-SNS
//     badges. Instagram counts comments only and Threads
//     replies only (see below), X counts like / retweet /
//     reply / quote rows.
//   commentsBySns: { x, instagram, threads } counts the same
//     Instagram comments and Threads replies as newComments,
//     and only X rows of kind reply (not likes / retweets /
//     quotes / follows). X uses collected_at, not posted_at.
//   reactions: the reaction events the stored data can
//     actually count inside the window — newComments plus
//     the x_reactions rows of kind like / retweet / reply /
//     quote first collected inside the window (follow rows
//     are account events, not post reactions, and are left
//     out). Instagram / Threads likes, shares and saves have
//     no per-event rows in the history sheet — only rolling
//     30-day totals, whose day-over-day change is not a
//     reaction count — so they are not included; aggregated
//     X like notifications likewise only name some actors,
//     so this is a floor, not a platform total.
// When no complete account row exists yet (history sheet
// unconfigured, tab missing, or no complete collection),
// every figure is null and asOf is null: unknown, not zero.

import { getScriptProperty_ } from './auth.js';
import { SNS_DAY_MS } from './instagramDaily.js';
import { SNS_HISTORY_ACCOUNT_COLUMNS } from './historyWrite.js';
import { historyTextOrNull_, historyTimestampOrNull_, openHistorySpreadsheet_, readHistoryTabObjects_ } from './sheetRead.js';
import { snsHistoryNumberCell_ } from './snsHistoryRead.js';
import { jsonOut_ } from './ga4.js';
import { COMMENTS_RSS_CHANNELS } from './comments.js';
import { SNS_HISTORY_X_REACTIONS_COLUMNS, SNS_X_REACTIONS_TAB } from './xReactions.js';

const STATUSBOARD_TOKEN_PROPERTY = 'STATUSBOARD_TOKEN';
// The account tab grows by a row an hour forever; the summary
// only needs the newest complete row and one from 24 hours
// before it, so only the tail is read. 200 rows is about
// eight days of hourly collections — far more than the
// window, with room for partial rows in between.
const STATUSBOARD_ACCOUNT_TAIL_ROWS = 200;
const STATUSBOARD_OWN_INSTAGRAM_USERNAME = 'freddiefujiwara';
const STATUSBOARD_X_REACTION_KINDS = ['like', 'retweet', 'reply', 'quote'];

// An instant as ISO 8601 in +09:00 (JST never shifts, so the
// fixed offset is exact).
function statusboardJstIso_(atMs) {
  return new Date(atMs + 9 * 60 * 60 * 1000)
    .toISOString()
    .replace(/Z$/, '+09:00');
}

// The complete account rows as { atMs, total }, oldest first.
// Rows without a parseable collected_at or with any of the
// completeness columns blank are dropped (see the header).
function statusboardCompleteAccountRows_(accountRows) {
  const complete = [];
  (accountRows || []).forEach((row) => {
    if (!row || typeof row !== 'object') {
      return;
    }
    const iso = historyTimestampOrNull_(row.collected_at);
    const atMs = iso ? Date.parse(iso) : NaN;
    const total = snsHistoryNumberCell_(row.total_followers);
    if (
      !Number.isFinite(atMs) ||
      typeof total !== 'number' ||
      typeof snsHistoryNumberCell_(row.ig_followers) !== 'number' ||
      typeof snsHistoryNumberCell_(row.threads_followers) !== 'number' ||
      typeof snsHistoryNumberCell_(row.youtube_subscribers) !== 'number' ||
      typeof snsHistoryNumberCell_(row.x_followers) !== 'number'
    ) {
      return;
    }
    complete.push({ atMs, total });
  });
  return complete.sort((a, b) => a.atMs - b.atMs);
}

// How many rows carry a parseable timestamp in (fromMs, toMs]
// in the given field and pass the optional filter.
function statusboardCountInWindow_(rows, field, fromMs, toMs, keep) {
  let count = 0;
  (rows || []).forEach((row) => {
    if (!row || typeof row !== 'object') {
      return;
    }
    if (keep && !keep(row)) {
      return;
    }
    const iso = historyTimestampOrNull_(row[field]);
    const atMs = iso ? Date.parse(iso) : NaN;
    if (Number.isFinite(atMs) && atMs > fromMs && atMs <= toMs) {
      count += 1;
    }
  });
  return count;
}

// The summary from already-read history rows:
// { accountRows, igCommentRows, threadsReplyRows,
//   xReactionRows }, each an array of row objects keyed by
// column name (missing tabs arrive as []).
function buildStatusboardSummary_(data, nowMs) {
  const input = data || {};
  const complete = statusboardCompleteAccountRows_(input.accountRows);
  if (!complete.length) {
    return {
      ok: true,
      followers: null,
      followersDelta: null,
      newComments: null,
      reactions: null,
      reactionsBySns: null,
      commentsBySns: null,
      asOf: null,
    };
  }
  const latest = complete[complete.length - 1];
  const endMs = Math.max(
    latest.atMs,
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : latest.atMs
  );
  const fromMs = endMs - SNS_DAY_MS;
  // Morning-slot snapshots for followersDelta (see header):
  // the newest complete row at or before the latest 06:00 JST
  // slot, against the same slot a day earlier.
  const rowAtOrBefore = (atMs) => {
    let best = null;
    complete.forEach((row) => {
      if (row.atMs <= atMs) best = row;
    });
    return best;
  };
  const jst = new Date(latest.atMs + 9 * 60 * 60 * 1000);
  let slotMs =
    Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), 6) -
    9 * 60 * 60 * 1000;
  if (slotMs > latest.atMs) slotMs -= SNS_DAY_MS;
  const morning = rowAtOrBefore(slotMs);
  const morningBaseline = rowAtOrBefore(slotMs - SNS_DAY_MS);
  const igComments = statusboardCountInWindow_(
    input.igCommentRows,
    'posted_at',
    fromMs,
    endMs,
    (row) =>
      (historyTextOrNull_(row.username) || '').toLowerCase() !==
      STATUSBOARD_OWN_INSTAGRAM_USERNAME
  );
  const threadsReplies = statusboardCountInWindow_(
    input.threadsReplyRows,
    'posted_at',
    fromMs,
    endMs
  );
  const newComments = igComments + threadsReplies;
  const xReactions = statusboardCountInWindow_(
    input.xReactionRows,
    'collected_at',
    fromMs,
    endMs,
    (row) =>
      STATUSBOARD_X_REACTION_KINDS.indexOf(
        historyTextOrNull_(row.kind) || ''
      ) >= 0
  );
  const xReplies = statusboardCountInWindow_(
    input.xReactionRows,
    'collected_at',
    fromMs,
    endMs,
    (row) => historyTextOrNull_(row.kind) === 'reply'
  );
  return {
    ok: true,
    followers: latest.total,
    followersDelta:
      morning && morningBaseline ? morning.total - morningBaseline.total : null,
    newComments,
    reactions: newComments + xReactions,
    reactionsBySns: {
      x: xReactions,
      instagram: igComments,
      threads: threadsReplies,
    },
    commentsBySns: { x: xReplies, instagram: igComments, threads: threadsReplies },
    asOf: statusboardJstIso_(latest.atMs),
  };
}

// The newest STATUSBOARD_ACCOUNT_TAIL_ROWS data rows of the
// account tab as row objects, read positionally against
// SNS_HISTORY_ACCOUNT_COLUMNS like the other sheet readers.
// A missing or empty tab reads as [].
function readStatusboardAccountRows_(spreadsheet) {
  const sheet = spreadsheet.getSheetByName('account');
  if (!sheet || sheet.getLastRow() < 2) {
    return [];
  }
  const lastRow = sheet.getLastRow();
  const firstRow = Math.max(2, lastRow - STATUSBOARD_ACCOUNT_TAIL_ROWS + 1);
  return sheet
    .getRange(
      firstRow,
      1,
      lastRow - firstRow + 1,
      SNS_HISTORY_ACCOUNT_COLUMNS.length
    )
    .getValues()
    .map((cells) => {
      const row = {};
      SNS_HISTORY_ACCOUNT_COLUMNS.forEach((column, index) => {
        row[column] = cells ? cells[index] : '';
      });
      return row;
    });
}

// Serves action=statusboard_summary. The token check comes
// first and fails closed; only then is the history sheet
// opened. With the history sheet unconfigured the summary is
// the all-null shape, like the empty comments feed.
function serveStatusboardSummary_(parameter) {
  try {
    const expected = getScriptProperty_(STATUSBOARD_TOKEN_PROPERTY);
    if (!expected || !parameter || parameter.token !== expected) {
      return jsonOut_({ ok: false });
    }
    const spreadsheet = openHistorySpreadsheet_();
    if (!spreadsheet) {
      return jsonOut_(buildStatusboardSummary_({}));
    }
    const instagram = COMMENTS_RSS_CHANNELS.instagram;
    const threads = COMMENTS_RSS_CHANNELS.threads;
    return jsonOut_(
      buildStatusboardSummary_({
        accountRows: readStatusboardAccountRows_(spreadsheet),
        igCommentRows:
          readHistoryTabObjects_(spreadsheet, instagram.tab, instagram.columns) ||
          [],
        threadsReplyRows:
          readHistoryTabObjects_(spreadsheet, threads.tab, threads.columns) ||
          [],
        xReactionRows:
          readHistoryTabObjects_(
            spreadsheet,
            SNS_X_REACTIONS_TAB,
            SNS_HISTORY_X_REACTIONS_COLUMNS
          ) || [],
      }, Date.now())
    );
  } catch {
    return jsonOut_({ ok: false, status: 502, error: 'summary unavailable' });
  }
}

export { STATUSBOARD_ACCOUNT_TAIL_ROWS, STATUSBOARD_TOKEN_PROPERTY, buildStatusboardSummary_, readStatusboardAccountRows_, serveStatusboardSummary_, statusboardCompleteAccountRows_, statusboardCountInWindow_, statusboardJstIso_ };
