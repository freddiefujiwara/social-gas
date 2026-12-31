import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

// The StatusBoard summary (action=statusboard_summary): a
// read-only aggregate over the history tabs behind its own
// STATUSBOARD_TOKEN. All fixtures are dummy values.
describe('StatusBoard summary', () => {
  let outputs;
  let store;
  let sheets;
  let spreadsheet;

  const makeSheet = () => {
    const sheet = {
      rows: [],
      getLastRow() {
        return sheet.rows.length;
      },
      getRange(row, col, numRows, numCols) {
        return {
          setValues: (values) => {
            values.forEach((valueRow, i) => {
              sheet.rows[row - 1 + i] = valueRow.slice();
            });
          },
          getValues: () => {
            const out = [];
            for (let i = 0; i < numRows; i++) {
              const source = sheet.rows[row - 1 + i] || [];
              out.push(
                source.slice(col - 1, col - 1 + (numCols || source.length))
              );
            }
            return out;
          },
        };
      },
    };
    return sheet;
  };

  const seedTab = (name, columns, dataRows) => {
    const sheet = makeSheet();
    sheet.rows.push(columns.slice());
    dataRows.forEach((row) => sheet.rows.push(row.slice()));
    sheets[name] = sheet;
    return sheet;
  };

  // One account row object; complete unless a figure is
  // overridden with a blank.
  const accountRow = (collected_at, total, overrides) =>
    Object.assign(
      {
        collected_at,
        ig_followers: 100,
        threads_followers: 100,
        youtube_subscribers: 100,
        x_followers: 100,
        total_followers: total,
      },
      overrides || {}
    );

  const toCells = (columns, row) =>
    columns.map((column) => (column in row ? row[column] : ''));

  beforeEach(() => {
    vi.clearAllMocks();
    outputs = [];
    store = {};
    sheets = {};
    spreadsheet = {
      getSheetByName: (name) => sheets[name] || null,
      insertSheet: (name) => {
        sheets[name] = makeSheet();
        return sheets[name];
      },
    };
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (key) => (key in store ? store[key] : null),
        setProperty: (key, value) => {
          store[key] = value;
        },
        deleteProperty: (key) => {
          delete store[key];
        },
      }),
    };
    global.ContentService = {
      createTextOutput: vi.fn((text) => {
        const out = {
          text,
          mimeType: null,
          setMimeType(m) {
            this.mimeType = m;
            return this;
          },
        };
        outputs.push(out);
        return out;
      }),
      MimeType: {
        JSON: 'application/json',
        HTML: 'text/html',
        XML: 'text/xml',
      },
    };
    global.SpreadsheetApp = { openById: vi.fn(() => spreadsheet) };
  });

  describe('buildStatusboardSummary_', () => {
    it('summarizes reactions over 24h and followersDelta at the morning slot', () => {
      const summary = Code.buildStatusboardSummary_({
        accountRows: [
          // Morning-slot baseline (06:00 the day before the slot).
          accountRow('2029-12-31T06:00:00+09:00', 990),
          accountRow('2030-01-01T00:00:00+09:00', 1000),
          // Inside the window: not the baseline.
          accountRow('2030-01-01T12:00:00+09:00', 1005),
          // Latest complete row (stored as a UTC timestamp).
          accountRow('2030-01-01T15:00:00.000Z', 1012),
          // Newer but partial (a failed collection): never the
          // snapshot, so asOf stays at the complete row above.
          accountRow('2030-01-02T01:00:00+09:00', 100, {
            ig_followers: '',
          }),
        ],
        igCommentRows: [
          { username: 'alice', posted_at: '2030-01-01T23:00:00+09:00' },
          // Exactly at asOf: inside the window.
          { username: 'bob', posted_at: '2030-01-02T00:00:00+09:00' },
          // The owner's own reply: not a new comment to notice.
          {
            username: 'freddiefujiwara',
            posted_at: '2030-01-01T22:00:00+09:00',
          },
          // Exactly at the window start: outside (start-exclusive).
          { username: 'carol', posted_at: '2030-01-01T00:00:00+09:00' },
          { username: 'dave', posted_at: 'not-a-date' },
        ],
        threadsReplyRows: [
          { username: 'erin', posted_at: '2030-01-01T10:00:00+09:00' },
          // After asOf: not counted yet.
          { username: 'frank', posted_at: '2030-01-02T02:00:00+09:00' },
        ],
        xReactionRows: [
          { kind: 'like', collected_at: '2030-01-01T09:00:00+09:00' },
          { kind: 'retweet', collected_at: '2030-01-01T20:00:00+09:00' },
          // Account event, not a post reaction.
          { kind: 'follow', collected_at: '2030-01-01T20:00:00+09:00' },
          // Before the window.
          { kind: 'reply', collected_at: '2029-12-31T23:00:00+09:00' },
          // After asOf.
          { kind: 'quote', collected_at: '2030-01-02T03:00:00+09:00' },
        ],
      });
      expect(summary).toEqual({
        ok: true,
        followers: 1012,
        followersDelta: 10,
        newComments: 3,
        // 3 comments + 2 X reactions.
        reactions: 5,
        reactionsBySns: { x: 2, instagram: 2, threads: 1 },
        commentsBySns: { x: 0, instagram: 2, threads: 1 },
        asOf: '2030-01-02T00:00:00.000+09:00',
      });
    });

    it('counts fast-collected rows after asOf when now is later', () => {
      const summary = Code.buildStatusboardSummary_(
        {
          accountRows: [accountRow('2030-01-02T00:00:00+09:00', 1000)],
          igCommentRows: [
            { username: 'alice', posted_at: '2030-01-02T00:10:00+09:00' },
          ],
          threadsReplyRows: [
            { username: 'erin', posted_at: '2030-01-02T00:12:00+09:00' },
          ],
          xReactionRows: [
            { kind: 'like', collected_at: '2030-01-02T00:14:00+09:00' },
          ],
        },
        Date.parse('2030-01-02T00:15:00+09:00')
      );
      expect(summary.reactions).toBe(3);
      expect(summary.reactionsBySns).toEqual({
        x: 1,
        instagram: 1,
        threads: 1,
      });
      expect(summary.asOf).toBe('2030-01-02T00:00:00.000+09:00');
    });

    it('counts only X replies within the trailing 24h window with zero for missing sources', () => {
      const summary = Code.buildStatusboardSummary_({
        accountRows: [accountRow('2030-01-02T00:00:00+09:00', 1000)],
        xReactionRows: [
          { kind: 'reply', collected_at: '2030-01-01T00:15:00+09:00' },
          { kind: 'reply', collected_at: '2030-01-01T00:15:01+09:00' },
          { kind: 'reply', collected_at: '2030-01-02T00:15:00+09:00' },
          { kind: 'reply', collected_at: '2030-01-02T00:15:01+09:00' },
          { kind: 'reply', collected_at: 'bad-date' },
          { kind: 'like', collected_at: '2030-01-02T00:00:00+09:00' },
          { kind: 'retweet', collected_at: '2030-01-02T00:00:00+09:00' },
          { kind: 'quote', collected_at: '2030-01-02T00:00:00+09:00' },
          { kind: 'follow', collected_at: '2030-01-02T00:00:00+09:00' },
        ],
      }, Date.parse('2030-01-02T00:15:00+09:00'));
      expect(summary.commentsBySns).toEqual({ x: 2, instagram: 0, threads: 0 });
      expect(summary.reactionsBySns).toEqual({ x: 5, instagram: 0, threads: 0 });
      expect(summary.newComments).toBe(0);
    });

    it('reports a negative delta and a null delta without a baseline', () => {
      const dropped = Code.buildStatusboardSummary_({
        accountRows: [
          accountRow('2029-12-31T06:00:00+09:00', 1000),
          accountRow('2030-01-01T06:00:00+09:00', 990),
          accountRow('2030-01-02T00:00:00+09:00', 995),
        ],
      });
      // Morning slot (Jan 1 06:00) vs the day before, not the
      // latest row: 990 - 1000.
      expect(dropped.followersDelta).toBe(-10);

      const noBaseline = Code.buildStatusboardSummary_({
        accountRows: [
          accountRow('2030-01-01T23:00:00+09:00', 1000),
          accountRow('2030-01-02T00:00:00+09:00', 1001),
        ],
      });
      expect(noBaseline.followers).toBe(1001);
      expect(noBaseline.followersDelta).toBeNull();
      expect(noBaseline.newComments).toBe(0);
      expect(noBaseline.reactions).toBe(0);
    });

    it('returns null figures when no complete account row exists', () => {
      const empty = {
        ok: true,
        followers: null,
        followersDelta: null,
        newComments: null,
        reactions: null,
        reactionsBySns: null,
        commentsBySns: null,
        asOf: null,
      };
      expect(Code.buildStatusboardSummary_({})).toEqual(empty);
      expect(
        Code.buildStatusboardSummary_({
          accountRows: [
            accountRow('2030-01-02T00:00:00+09:00', 100, {
              x_followers: '',
            }),
            accountRow('not-a-date', 1000),
          ],
          igCommentRows: [
            { username: 'alice', posted_at: '2030-01-01T23:00:00+09:00' },
          ],
        })
      ).toEqual(empty);
    });
  });

  describe('readStatusboardAccountRows_', () => {
    it('reads only the tail of the account tab', () => {
      const columns = Code.SNS_HISTORY_ACCOUNT_COLUMNS;
      const rows = [];
      for (let i = 0; i < 205; i++) {
        rows.push(
          toCells(
            columns,
            accountRow('2030-01-01T00:00:00+09:00', 1000 + i)
          )
        );
      }
      seedTab('account', columns, rows);
      const tail = Code.readStatusboardAccountRows_(spreadsheet);
      expect(tail).toHaveLength(Code.STATUSBOARD_ACCOUNT_TAIL_ROWS);
      expect(tail[0].total_followers).toBe(1005);
      expect(tail[tail.length - 1].total_followers).toBe(1204);
    });

    it('reads a missing tab as no rows', () => {
      expect(Code.readStatusboardAccountRows_(spreadsheet)).toEqual([]);
    });
  });

  describe('serveStatusboardSummary_ via doGet', () => {
    const callSummary = (parameter) => Code.doGet({ parameter, headers: {} });

    beforeEach(() => {
      store.SNS_HISTORY_SHEET_ID = 'dummy-history-sheet-id';
      seedTab('account', Code.SNS_HISTORY_ACCOUNT_COLUMNS, [
        toCells(
          Code.SNS_HISTORY_ACCOUNT_COLUMNS,
          accountRow('2029-12-31T06:00:00+09:00', 990)
        ),
        toCells(
          Code.SNS_HISTORY_ACCOUNT_COLUMNS,
          accountRow('2030-01-01T00:00:00+09:00', 1000)
        ),
        toCells(
          Code.SNS_HISTORY_ACCOUNT_COLUMNS,
          accountRow('2030-01-02T00:00:00+09:00', 1012)
        ),
      ]);
      seedTab('ig_comments', Code.SNS_HISTORY_IG_COMMENTS_COLUMNS, [
        toCells(Code.SNS_HISTORY_IG_COMMENTS_COLUMNS, {
          comment_id: 'c1',
          username: 'alice',
          posted_at: '2030-01-01T23:00:00+09:00',
        }),
      ]);
      seedTab('x_reactions', Code.SNS_HISTORY_X_REACTIONS_COLUMNS, [
        toCells(Code.SNS_HISTORY_X_REACTIONS_COLUMNS, {
          reaction_key: 'like|p1|alice',
          kind: 'like',
          collected_at: '2030-01-01T20:00:00+09:00',
        }),
        toCells(Code.SNS_HISTORY_X_REACTIONS_COLUMNS, {
          reaction_key: 'reply|p1|alice',
          kind: 'reply',
          collected_at: '2030-01-01T21:00:00+09:00',
        }),
      ]);
      // No threads_replies tab: it reads as no rows.
    });

    it('refuses every request while STATUSBOARD_TOKEN is unset', () => {
      const out = callSummary({
        action: 'statusboard_summary',
        token: 'dummy-token',
      });
      expect(JSON.parse(out.text)).toEqual({ ok: false });
      expect(global.SpreadsheetApp.openById).not.toHaveBeenCalled();
    });

    it('refuses a mismatched or missing token with exactly { ok: false }', () => {
      store.STATUSBOARD_TOKEN = 'dummy-token';
      expect(
        JSON.parse(
          callSummary({ action: 'statusboard_summary', token: 'wrong' }).text
        )
      ).toEqual({ ok: false });
      expect(
        JSON.parse(callSummary({ action: 'statusboard_summary' }).text)
      ).toEqual({ ok: false });
      expect(global.SpreadsheetApp.openById).not.toHaveBeenCalled();
    });

    it('serves the summary to the matching token', () => {
      store.STATUSBOARD_TOKEN = 'dummy-token';
      const out = callSummary({
        action: 'statusboard_summary',
        token: 'dummy-token',
      });
      expect(out.mimeType).toBe('application/json');
      expect(JSON.parse(out.text)).toEqual({
        ok: true,
        followers: 1012,
        followersDelta: 10,
        newComments: 1,
        reactions: 3,
        reactionsBySns: { x: 2, instagram: 1, threads: 0 },
        commentsBySns: { x: 1, instagram: 1, threads: 0 },
        asOf: '2030-01-02T00:00:00.000+09:00',
      });
    });

    it('does not expose internal history-sheet errors to a matching token', () => {
      store.STATUSBOARD_TOKEN = 'dummy-token';
      global.SpreadsheetApp.openById.mockImplementationOnce(() => {
        throw new Error('dummy private metadata from dummy-history-sheet-id');
      });
      const out = callSummary({ action: 'statusboard_summary', token: 'dummy-token' });
      expect(global.SpreadsheetApp.openById).toHaveBeenCalledTimes(1);
      expect(JSON.parse(out.text)).toEqual({
        ok: false,
        status: 502,
        error: 'summary unavailable',
      });
    });

    it('does not expose internal errors from the token lookup', () => {
      global.PropertiesService.getScriptProperties = () => {
        throw new Error('dummy private metadata from property lookup');
      };
      const out = callSummary({ action: 'statusboard_summary', token: 'dummy-token' });
      expect(global.SpreadsheetApp.openById).not.toHaveBeenCalled();
      expect(JSON.parse(out.text)).toEqual({
        ok: false,
        status: 502,
        error: 'summary unavailable',
      });
    });

    it('serves null figures while the history sheet is unconfigured', () => {
      store.STATUSBOARD_TOKEN = 'dummy-token';
      delete store.SNS_HISTORY_SHEET_ID;
      const out = callSummary({
        action: 'statusboard_summary',
        token: 'dummy-token',
      });
      expect(JSON.parse(out.text)).toEqual({
        ok: true,
        followers: null,
        followersDelta: null,
        newComments: null,
        reactions: null,
        reactionsBySns: null,
        commentsBySns: null,
        asOf: null,
      });
    });
  });
});
