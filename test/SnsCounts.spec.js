import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as Code from '../src/Code.js';

const MAIN_IG_ID = '17841401041540002';
const SUB_IG_ID = '17841434285478967';
const THREADS_ID = '17841462976834295';
const CHANNEL_ID = 'UCbiDZXbr391oT_vsRiqwPFg';

describe('SNS follower counts', () => {
  let outputs;
  let store;
  let fetchHandler;
  let triggers;
  let createdTriggers;

  const res = (status, body) => ({
    getResponseCode: () => status,
    getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    outputs = [];
    store = {};
    triggers = [];
    createdTriggers = [];
    fetchHandler = () => {
      throw new Error('unexpected fetch');
    };
    delete global.YouTube;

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
      MimeType: { JSON: 'application/json' },
    };
    global.UrlFetchApp = {
      fetch: vi.fn((url, options) => fetchHandler(url, options)),
    };
    global.ScriptApp = {
      getOAuthToken: vi.fn(() => 'test-token'),
      getProjectTriggers: vi.fn(() => triggers),
      deleteTrigger: vi.fn((trigger) => {
        triggers = triggers.filter((t) => t !== trigger);
      }),
      newTrigger: vi.fn((handler) => ({
        timeBased: () => ({
          everyHours: (hours) => ({
            create: () => {
              createdTriggers.push({ handler, hours });
            },
          }),
          everyMinutes: (minutes) => ({
            create: () => {
              createdTriggers.push({ handler, minutes });
            },
          }),
        }),
      })),
    };
  });

  const lastJson = () => JSON.parse(outputs[outputs.length - 1].text);

  // The private actions sit behind the auth gate, so the
  // sns_detail / sns_history tests present a freshly issued share
  // token. The digest mock returns constant bytes, which is fine:
  // issuing and validating hash through the same function.
  const testShareToken = () => {
    global.Utilities = {
      computeDigest: vi.fn(() => new Array(32).fill(7)),
      getUuid: vi.fn(() => '12345678-1234-1234-1234-1234567890ab'),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
    };
    return Code.issueShareSession_().share_token;
  };

  const mockYouTube = (result) => {
    global.YouTube = {
      Channels: {
        list: vi.fn((part) => (part === 'statistics' ? result : { items: [] })),
      },
      PlaylistItems: { list: vi.fn(() => ({ items: [] })) },
      Videos: { list: vi.fn(() => ({ items: [] })) },
    };
  };

  const mockYouTubeFull = () => {
    global.YouTube = {
      Channels: {
        list: vi.fn((part) => {
          if (part === 'statistics') {
            return {
              items: [
                {
                  statistics: {
                    subscriberCount: '8',
                    viewCount: '123456',
                    videoCount: '42',
                  },
                },
              ],
            };
          }
          if (part === 'contentDetails') {
            return {
              items: [
                { contentDetails: { relatedPlaylists: { uploads: 'UUuploads' } } },
              ],
            };
          }
          throw new Error('unexpected part: ' + part);
        }),
      },
      PlaylistItems: {
        list: vi.fn(() => ({
          items: [
            {
              snippet: {
                title: '川口の歌',
                publishedAt: '2026-11-08T00:00:00Z',
                resourceId: { videoId: 'vid1' },
              },
            },
          ],
        })),
      },
      Videos: {
        list: vi.fn(() => ({
          items: [
            {
              id: 'vid1',
              statistics: { viewCount: '1000', likeCount: '50', commentCount: '4' },
              contentDetails: { duration: 'PT3M25S' },
            },
          ],
        })),
      },
    };
  };

  const totalValueBody = (name, value, breakdowns) => ({
    data: [
      {
        name,
        period: 'day',
        total_value: breakdowns ? { value, breakdowns } : { value },
      },
    ],
  });

  // The shape production actually returns for follows_and_unfollows
  // (confirmed by debugSnsInsights on 2026-11-09): total_value has
  // no plain number, only the follow_type breakdown, labelled by the
  // resulting state — FOLLOWER = new follows, NON_FOLLOWER =
  // unfollows.
  const followsBreakdownBody = () => ({
    data: [
      {
        name: 'follows_and_unfollows',
        period: 'day',
        total_value: {
          breakdowns: [
            {
              dimension_keys: ['follow_type'],
              results: [
                { dimension_values: ['FOLLOWER'], value: 498 },
                { dimension_values: ['NON_FOLLOWER'], value: 58 },
              ],
            },
          ],
        },
      },
    ],
  });

  // Per-day follows responses. Production debugging on
  // 2026-11-09 settled the only form that can yield a day
  // series: follows_and_unfollows rejects the plain period=day
  // form and answers metric_type=total_value only as a
  // whole-window split, so the collector asks once per JST
  // calendar day with that day's since/until window and reads
  // the same follow_type breakdown shape as the totals. The
  // values below are keyed by JST date; unlisted days report
  // 0/0, and a null side means the day's response does not
  // report that side (it stays null, never 0).
  const DAILY_FOLLOWS_BY_DATE = {
    '2026-11-07': { follows: 12, unfollows: 1 },
    '2026-11-08': { follows: 20, unfollows: 3 },
    '2026-11-09': { follows: 7, unfollows: null },
  };

  const followsDayBody = (entry) => {
    const results = [];
    if (entry.follows !== null && entry.follows !== undefined) {
      results.push({ dimension_values: ['FOLLOWER'], value: entry.follows });
    }
    if (entry.unfollows !== null && entry.unfollows !== undefined) {
      results.push({
        dimension_values: ['NON_FOLLOWER'],
        value: entry.unfollows,
      });
    }
    return {
      data: [
        {
          name: 'follows_and_unfollows',
          period: 'day',
          total_value: {
            breakdowns: [{ dimension_keys: ['follow_type'], results }],
          },
        },
      ],
    };
  };

  // Tells a one-day insights window from the 30-day totals
  // window by the span between a request's since and until.
  const isDayWindowUrl = (url) => {
    const since = Number((String(url).match(/[?&]since=(\d+)/) || [])[1]);
    const until = Number((String(url).match(/[?&]until=(\d+)/) || [])[1]);
    return until - since < 2 * 24 * 60 * 60;
  };

  // The JST date a one-day request is for: its since is the
  // day's 00:00 JST, so shifting by the JST offset and reading
  // the UTC date gives the key.
  const jstDateOfUrl = (url) => {
    const since = Number((String(url).match(/[?&]since=(\d+)/) || [])[1]);
    return new Date((since + 9 * 60 * 60) * 1000).toISOString().slice(0, 10);
  };

  const dailyFollowsBodyForUrl = (url) =>
    followsDayBody(
      DAILY_FOLLOWS_BY_DATE[jstDateOfUrl(url)] || { follows: 0, unfollows: 0 }
    );

  // The series the per-day mock yields with the clock frozen at
  // 2026-11-09 12:00 JST: the 30 JST days 2026-10-11 ..
  // 2026-11-09, ascending.
  const DAILY_FOLLOWS_SERIES = (() => {
    const series = [];
    for (let day = 11; day <= 31; day++) {
      series.push({ date: '2026-10-' + day, follows: 0, unfollows: 0 });
    }
    for (let day = 1; day <= 9; day++) {
      const date = '2026-11-0' + day;
      const entry = DAILY_FOLLOWS_BY_DATE[date] || { follows: 0, unfollows: 0 };
      series.push({ date, follows: entry.follows, unfollows: entry.unfollows });
    }
    return series;
  })();

  // Pins Date.now() so the per-day follows series (keyed by the
  // JST calendar days ending today) has a stable "today":
  // 2026-11-09 12:00 JST.
  const freezeNowAtNov9 = () =>
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T03:00:00.000Z'));

  const demographicsBody = (dims, results) => ({
    data: [
      {
        name: 'follower_demographics',
        period: 'lifetime',
        total_value: { value: 1991, breakdowns: [{ dimension_keys: dims, results }] },
      },
    ],
  });

  const MEDIA_LIST = [
    {
      id: 'media-reel-1',
      media_type: 'VIDEO',
      media_product_type: 'REELS',
      caption: 'リールのキャプション',
      timestamp: '2026-11-08T03:00:00+0000',
      permalink: 'https://www.instagram.com/reel/ABC/',
      thumbnail_url: 'https://example.com/thumb1.jpg',
    },
    {
      id: 'media-image-1',
      media_type: 'IMAGE',
      media_product_type: 'FEED',
      caption: '写真のキャプション',
      timestamp: '2026-11-07T03:00:00+0000',
      permalink: 'https://www.instagram.com/p/DEF/',
      // Photos carry no thumbnail_url; the image itself rides
      // media_url and becomes the entry's thumbnail_url.
      media_url: 'https://example.com/image1.jpg',
    },
  ];

  const mediaInsightsBody = (pairs) => ({
    data: pairs.map(([name, value]) => ({
      name,
      period: 'lifetime',
      values: [{ value }],
    })),
  });

  const metricFromUrl = (url) => {
    const match = url.match(/[?&]metric=([a-z_]+)/);
    return match ? match[1] : null;
  };

  const insightsBreakdownBody = (follower, nonFollower, total) => ({
    data: [
      {
        name: 'views',
        period: 'day',
        total_value: {
          value: total,
          breakdowns: [
            {
              dimension_keys: ['follow_type'],
              results: [
                { dimension_values: ['FOLLOWER'], value: follower },
                { dimension_values: ['NON_FOLLOWER'], value: nonFollower },
              ],
            },
          ],
        },
      },
    ],
  });

  const mockGraphSuccess = () => {
    const accountTotals = {
      reach: 5000,
      accounts_engaged: 1200,
      total_interactions: 3000,
      likes: 2000,
      comments: 300,
      shares: 400,
      saves: 300,
      profile_links_taps: 46,
    };
    fetchHandler = (url) => {
      if (url.includes('graph.threads.net') && url.includes(THREADS_ID)) {
        return res(200, totalValueBody('followers_count', 252));
      }
      if (url.includes('/media?')) {
        return res(200, { data: MEDIA_LIST });
      }
      if (url.includes('media-reel-1/insights')) {
        return res(
          200,
          mediaInsightsBody([
            ['views', 1000],
            ['reach', 900],
            ['likes', 50],
            ['comments', 5],
            ['shares', 3],
            ['saved', 7],
            ['total_interactions', 65],
            ['ig_reels_avg_watch_time', 8500],
            ['ig_reels_video_view_total_time', 765432],
          ])
        );
      }
      if (url.includes('media-image-1/insights')) {
        return res(
          200,
          mediaInsightsBody([
            ['views', 100],
            ['reach', 90],
            ['likes', 10],
            ['comments', 1],
            ['shares', 0],
            ['saved', 2],
            ['total_interactions', 13],
          ])
        );
      }
      if (url.includes('fields=media_count')) {
        return res(200, { media_count: 2404 });
      }
      if (url.includes('/insights') && url.includes('metric=follower_demographics')) {
        if (url.includes('breakdown=age,gender')) {
          return res(
            200,
            demographicsBody(
              ['age', 'gender'],
              [
                { dimension_values: ['35-44', 'M'], value: 300 },
                { dimension_values: ['25-34', 'F'], value: 500 },
              ]
            )
          );
        }
        if (url.includes('breakdown=city')) {
          return res(
            200,
            demographicsBody(
              ['city'],
              [
                { dimension_values: ['Tokyo'], value: 100 },
                { dimension_values: ['Kawaguchi'], value: 800 },
              ]
            )
          );
        }
        if (url.includes('breakdown=country')) {
          return res(
            200,
            demographicsBody(
              ['country'],
              [
                { dimension_values: ['JP'], value: 1500 },
                { dimension_values: ['US'], value: 20 },
              ]
            )
          );
        }
        throw new Error('unexpected demographics url: ' + url);
      }
      if (url.includes('/insights') && url.includes('metric=follows_and_unfollows')) {
        return isDayWindowUrl(url)
          ? res(200, dailyFollowsBodyForUrl(url))
          : res(200, followsBreakdownBody());
      }
      if (url.includes('/insights') && url.includes('breakdown=follow_type')) {
        return res(200, insightsBreakdownBody(370, 9630, 10000));
      }
      if (url.includes('/insights')) {
        const metric = metricFromUrl(url);
        if (metric in accountTotals) {
          return res(200, totalValueBody(metric, accountTotals[metric]));
        }
        throw new Error('unexpected insights metric: ' + metric);
      }
      if (url.includes('graph.facebook.com') && url.includes(MAIN_IG_ID)) {
        return res(200, { followers_count: 1988 });
      }
      if (url.includes('graph.facebook.com') && url.includes(SUB_IG_ID)) {
        return res(200, { followers_count: 59 });
      }
      throw new Error('unexpected url: ' + url);
    };
  };

  describe('doGet action=sns_counts', () => {
    it('returns nulls before the first collection, even without GA4_PROPERTY_ID', () => {
      Code.doGet({ parameter: { action: 'sns_counts' } });
      expect(lastJson()).toEqual({
        ok: true,
        action: 'sns_counts',
        collected_at: null,
        site_views_28d: null,
        youtube: { subscribers: null },
        instagram: {
          freddiefujiwara: null,
          anemone_cancer: null,
          media_count: null,
          views_30d: null,
          non_follower_pct: null,
          reach_30d: null,
          saves_30d: null,
          insights_error: null,
        },
        threads: { followers: null },
        x: { followers: null },
        tiktok: { followers: null },
      });
    });

    it('returns the stored snapshot projected to the public shape', () => {
      const snapshot = {
        collected_at: '2026-11-08T12:00:00.000Z',
        youtube: { subscribers: 8 },
        instagram: { freddiefujiwara: 1988, anemone_cancer: 59 },
        threads: { followers: 252 },
      };
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(snapshot);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      expect(lastJson()).toEqual({
        ok: true,
        action: 'sns_counts',
        collected_at: '2026-11-08T12:00:00.000Z',
        site_views_28d: null,
        youtube: { subscribers: 8 },
        instagram: {
          freddiefujiwara: 1988,
          anemone_cancer: 59,
          media_count: null,
          views_30d: null,
          non_follower_pct: null,
          reach_30d: null,
          saves_30d: null,
          insights_error: null,
        },
        threads: { followers: 252 },
        x: { followers: null },
        tiktok: { followers: null },
      });
    });

    it('exposes reach_30d and saves_30d from the stored snapshot', () => {
      const snapshot = {
        collected_at: '2026-11-08T12:00:00.000Z',
        youtube: { subscribers: 8 },
        instagram: {
          freddiefujiwara: 1988,
          anemone_cancer: 59,
          media_count: 2404,
          views_30d: 10000,
          non_follower_pct: 96.3,
          insights_error: null,
          reach_30d: 5000,
          interactions_30d: {
            total: 3000,
            likes: 2000,
            comments: 300,
            shares: 400,
            saves: 300,
          },
        },
        threads: { followers: 252 },
      };
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(snapshot);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(json.instagram.reach_30d).toBe(5000);
      expect(json.instagram.saves_30d).toBe(300);
    });

    it('never leaks the admin detail fields into the public response', () => {
      const snapshot = {
        collected_at: '2026-11-08T12:00:00.000Z',
        youtube: {
          subscribers: 8,
          total_views: 123456,
          video_count: 42,
          recent_videos: [{ id: 'vid1', title: 'secret-ish title' }],
          youtube_error: null,
        },
        instagram: {
          freddiefujiwara: 1988,
          anemone_cancer: 59,
          media_count: 2404,
          views_30d: 10000,
          non_follower_pct: 96.3,
          insights_error: null,
          reach_30d: 5000,
          profile_links_taps_30d: 46,
          profile_links_taps_source: 'daily_sum',
          demographics: { age_gender: [{ key: '25-34/F', value: 500 }] },
          recent_media: [{ id: 'media-1', caption: 'a caption' }],
        },
        threads: { followers: 252 },
      };
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(snapshot);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(Object.keys(json.youtube)).toEqual(['subscribers']);
      expect(Object.keys(json.instagram).sort()).toEqual(
        [
          'anemone_cancer',
          'freddiefujiwara',
          'insights_error',
          'media_count',
          'non_follower_pct',
          'reach_30d',
          'saves_30d',
          'views_30d',
        ].sort()
      );
      const text = outputs[outputs.length - 1].text;
      expect(text).not.toContain('recent_media');
      expect(text).not.toContain('profile_links_taps');
      expect(text).not.toContain('demographics');
      expect(text).not.toContain('total_views');
      expect(text).not.toContain('recent_videos');
      expect(text).not.toContain('a caption');
    });

    it('does not require authentication', () => {
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      Code.doGet({ parameter: { action: 'sns_counts' } });
      expect(lastJson().ok).toBe(true);
    });

    it('survives a corrupt stored snapshot', () => {
      store.SNS_COUNTS_SNAPSHOT = '{broken json';
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.collected_at).toBeNull();
    });
  });

  describe('doGet action=sns_counts site_views_28d', () => {
    let sheets;
    let openById;

    const makeSheet = () => {
      const sheet = {
        rows: [],
        getLastRow() {
          return sheet.rows.length;
        },
        getRange(row, col, numRows, numCols) {
          return {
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

    const blogTotalsSheet = (dataRows) => {
      const sheet = makeSheet();
      sheet.rows.push(Code.SNS_HISTORY_BLOG_TOTALS_COLUMNS.slice());
      dataRows.forEach((row) => sheet.rows.push(row.slice()));
      return sheet;
    };

    beforeEach(() => {
      sheets = {};
      const spreadsheet = {
        getSheetByName: (name) => sheets[name] || null,
      };
      openById = vi.fn(() => spreadsheet);
      global.SpreadsheetApp = { openById };
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
    });

    it('serves the stored blog_totals 28d views as a number', () => {
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify({
        collected_at: '2026-11-25T03:20:00.000Z',
        youtube: { subscribers: 13 },
        instagram: { freddiefujiwara: 2206 },
        threads: { followers: 263 },
        x: { followers: 1844 },
      });
      sheets.blog_totals = blogTotalsSheet([
        ['28d', 7369, 647, 1359, '2026-11-25T03:20:00.000Z'],
      ]);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(json.site_views_28d).toBe(7369);
      // The rest of the projection is untouched.
      expect(json.youtube).toEqual({ subscribers: 13 });
      expect(json.instagram.freddiefujiwara).toBe(2206);
      expect(json.threads).toEqual({ followers: 263 });
      expect(json.x).toEqual({ followers: 1844 });
    });

    it('is null when the 28d row is missing from blog_totals', () => {
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify({
        collected_at: '2026-11-25T03:20:00.000Z',
        threads: { followers: 263 },
      });
      sheets.blog_totals = blogTotalsSheet([
        ['7d', 100, 50, 60, '2026-11-25T03:20:00.000Z'],
      ]);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      expect(lastJson().site_views_28d).toBeNull();
    });

    it('is null when the blog_totals tab does not exist', () => {
      Code.doGet({ parameter: { action: 'sns_counts' } });
      expect(lastJson().site_views_28d).toBeNull();
    });

    it('is null, with the rest of the projection intact, when the totals read throws', () => {
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify({
        collected_at: '2026-11-25T03:20:00.000Z',
        youtube: { subscribers: 13 },
        instagram: { freddiefujiwara: 2206 },
        threads: { followers: 263 },
      });
      openById.mockImplementation(() => {
        throw new Error('drive exploded');
      });
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.site_views_28d).toBeNull();
      expect(json.youtube).toEqual({ subscribers: 13 });
      expect(json.instagram.freddiefujiwara).toBe(2206);
      expect(json.threads).toEqual({ followers: 263 });
    });

    it('is carried by the null-snapshot branch too', () => {
      sheets.blog_totals = blogTotalsSheet([
        ['28d', 7369, 647, 1359, '2026-11-25T03:20:00.000Z'],
      ]);
      Code.doGet({ parameter: { action: 'sns_counts' } });
      const json = lastJson();
      expect(json.collected_at).toBeNull();
      expect(json.site_views_28d).toBe(7369);
    });
  });

  describe('collectSnsCounts', () => {
    let nowSpy;
    beforeEach(() => {
      nowSpy = freezeNowAtNov9();
    });
    afterEach(() => {
      nowSpy.mockRestore();
    });

    it('collects all services and stores the snapshot', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      mockYouTubeFull();

      const snapshot = Code.collectSnsCounts();
      expect(snapshot.youtube).toEqual({
        subscribers: 8,
        total_views: 123456,
        video_count: 42,
        recent_videos: [
          {
            id: 'vid1',
            title: '川口の歌',
            published_at: '2026-11-08T00:00:00Z',
            views: 1000,
            likes: 50,
            comments: 4,
            duration_sec: 205,
            url: 'https://www.youtube.com/watch?v=vid1',
          },
        ],
        youtube_error: null,
      });
      expect(snapshot.instagram).toEqual({
        freddiefujiwara: 1988,
        anemone_cancer: 59,
        media_count: 2404,
        views_30d: 10000,
        non_follower_pct: 96.3,
        insights_error: null,
        reach_30d: 5000,
        accounts_engaged_30d: 1200,
        interactions_30d: { total: 3000, likes: 2000, comments: 300, shares: 400, saves: 300 },
        profile_links_taps_30d: 46,
        profile_links_taps_source: 'total_value',
        follows_30d: 498,
        unfollows_30d: 58,
        daily_follows: DAILY_FOLLOWS_SERIES,
        daily_follows_missing_days: 0,
        daily_follows_error: null,
        demographics: {
          age_gender: [
            { key: '25-34/F', value: 500 },
            { key: '35-44/M', value: 300 },
          ],
          top_cities: [
            { key: 'Kawaguchi', value: 800 },
            { key: 'Tokyo', value: 100 },
          ],
          top_countries: [
            { key: 'JP', value: 1500 },
            { key: 'US', value: 20 },
          ],
        },
        detail_error: null,
        recent_media: [
          {
            id: 'media-reel-1',
            type: 'REELS',
            posted_at: '2026-11-08T03:00:00+0000',
            caption: 'リールのキャプション',
            permalink: 'https://www.instagram.com/reel/ABC/',
            thumbnail_url: 'https://example.com/thumb1.jpg',
            views: 1000,
            reach: 900,
            likes: 50,
            comments: 5,
            shares: 3,
            saves: 7,
            avg_watch_sec: 8.5,
            total_watch_sec: 765,
            duration_sec: null,
          },
          {
            id: 'media-image-1',
            type: 'FEED',
            posted_at: '2026-11-07T03:00:00+0000',
            caption: '写真のキャプション',
            permalink: 'https://www.instagram.com/p/DEF/',
            thumbnail_url: 'https://example.com/image1.jpg',
            views: 100,
            reach: 90,
            likes: 10,
            comments: 1,
            shares: 0,
            saves: 2,
            avg_watch_sec: null,
            total_watch_sec: null,
            duration_sec: null,
          },
        ],
        media_error: null,
      });
      expect(snapshot.threads.followers).toBe(252);
      expect(snapshot.collected_at).toBeTruthy();
      expect(JSON.parse(store.SNS_COUNTS_SNAPSHOT)).toEqual(snapshot);
      expect(global.YouTube.Channels.list).toHaveBeenCalledWith('statistics', {
        id: CHANNEL_ID,
      });
    });

    it('leaves Meta services null when the token is not set', () => {
      mockYouTube({ items: [{ statistics: { subscriberCount: '8' } }] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.youtube.subscribers).toBe(8);
      expect(snapshot.instagram).toEqual({
        freddiefujiwara: null,
        anemone_cancer: null,
        media_count: null,
        views_30d: null,
        non_follower_pct: null,
        insights_error: null,
        reach_30d: null,
        accounts_engaged_30d: null,
        interactions_30d: { total: null, likes: null, comments: null, shares: null, saves: null },
        profile_links_taps_30d: null,
        profile_links_taps_source: null,
        follows_30d: null,
        unfollows_30d: null,
        daily_follows: null,
        daily_follows_missing_days: null,
        daily_follows_error: null,
        demographics: { age_gender: null, top_cities: null, top_countries: null },
        detail_error: null,
        recent_media: null,
        media_error: null,
      });
      expect(snapshot.threads.followers).toBeNull();
      expect(store.SNS_COUNTS_SNAPSHOT).toBeTruthy();
    });

    it('leaves failed services null and keeps the others', () => {
      store.META_ACCESS_TOKEN = 'expired-token';
      fetchHandler = () => res(400, { error: { message: 'Invalid OAuth access token' } });
      mockYouTube({ items: [{ statistics: { subscriberCount: '8' } }] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.youtube.subscribers).toBe(8);
      expect(snapshot.instagram.freddiefujiwara).toBeNull();
      expect(snapshot.threads.followers).toBeNull();
    });

    it('collects Meta counts when the YouTube service is unavailable', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.youtube.subscribers).toBeNull();
      expect(snapshot.instagram.freddiefujiwara).toBe(1988);
      expect(snapshot.threads.followers).toBe(252);
    });

    it('returns null subscribers for hidden counts and empty channels', () => {
      mockYouTube({ items: [{ statistics: { hiddenSubscriberCount: true } }] });
      expect(Code.fetchYouTubeChannelDetail_().subscribers).toBeNull();
      mockYouTube({ items: [] });
      expect(Code.fetchYouTubeChannelDetail_().subscribers).toBeNull();
      mockYouTube({ items: [{ statistics: { subscriberCount: '12' } }] });
      expect(Code.fetchYouTubeChannelDetail_().subscribers).toBe(12);
    });

    it('survives fetch throwing', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = () => {
        throw new Error('network down');
      };
      mockYouTube({ items: [{ statistics: { subscriberCount: '8' } }] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.instagram.freddiefujiwara).toBeNull();
      expect(snapshot.youtube.subscribers).toBe(8);
    });

    it('prefers the dedicated Threads token when one is set', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      let threadsUrl = '';
      fetchHandler = (url) => {
        if (url.includes('graph.threads.net')) {
          threadsUrl = url;
          return res(200, totalValueBody('followers_count', 252));
        }
        return res(200, { followers_count: 1 });
      };
      mockYouTube({ items: [] });
      Code.collectSnsCounts();
      expect(threadsUrl).toContain('/threads_insights?metric=followers_count');
      expect(threadsUrl).toContain('access_token=threads-token');
    });
  });

  describe('SNS history append', () => {
    let sheets;
    let spreadsheet;
    let openById;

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
                out.push(source.slice(col - 1, col - 1 + (numCols || source.length)));
              }
              return out;
            },
          };
        },
        appendRow(row) {
          sheet.rows.push(row.slice());
        },
        deleteRows(position, count) {
          sheet.rows.splice(position - 1, count);
        },
      };
      return sheet;
    };

    const fixtureSnapshot = () => ({
      collected_at: '2026-11-09T00:00:00.000Z',
      youtube: {
        subscribers: 8,
        total_views: 123456,
        video_count: 42,
        recent_videos: [
          {
            id: 'vid1',
            title: '川口の歌',
            published_at: '2026-11-08T00:00:00Z',
            views: 500,
            likes: 20,
            comments: 3,
            url: 'https://www.youtube.com/watch?v=vid1',
          },
        ],
        youtube_error: null,
      },
      instagram: {
        freddiefujiwara: 1988,
        anemone_cancer: 59,
        media_count: 2404,
        views_30d: 10000,
        non_follower_pct: 96.3,
        insights_error: null,
        reach_30d: 5000,
        accounts_engaged_30d: 1200,
        interactions_30d: { total: 3000, likes: 2000, comments: 300, shares: 400, saves: 300 },
        profile_links_taps_30d: 46,
        profile_links_taps_source: 'total_value',
        follows_30d: 498,
        unfollows_30d: 58,
        daily_follows: [
          { date: '2026-11-07', follows: 30, unfollows: 2 },
          { date: '2026-11-08', follows: null, unfollows: null },
          { date: '2026-11-09', follows: 12, unfollows: null },
        ],
        daily_follows_missing_days: 1,
        daily_follows_error: null,
        demographics: { age_gender: [], top_cities: [], top_countries: [] },
        detail_error: null,
        recent_media: [
          {
            id: 'media-reel-1',
            type: 'REELS',
            posted_at: '2026-11-08T03:00:00+0000',
            caption: 'リールのキャプション',
            permalink: 'https://www.instagram.com/reel/ABC/',
            thumbnail_url: 'https://example.com/thumb1.jpg',
            views: 1000,
            reach: 900,
            likes: 50,
            comments: 5,
            shares: 3,
            saves: 7,
            avg_watch_sec: 8.5,
            total_watch_sec: 765,
            duration_sec: 90.5,
          },
          {
            id: 'media-image-1',
            type: 'FEED',
            posted_at: '2026-11-07T03:00:00+0000',
            caption: '写真のキャプション',
            permalink: 'https://www.instagram.com/p/DEF/',
            views: 100,
            reach: 90,
            likes: 10,
            comments: 1,
            shares: 0,
            saves: 2,
            avg_watch_sec: null,
            total_watch_sec: null,
          },
        ],
        media_error: null,
      },
      threads: {
        followers: 252,
        recent_posts: [
          {
            id: 'th-post-1',
            type: 'TEXT_POST',
            posted_at: '2026-11-08T12:00:00Z',
            text: 'スレッズの投稿',
            permalink: 'https://www.threads.net/@freddiefujiwara/post/XYZ/',
            views: 100,
            likes: 10,
            replies: 2,
            reposts: 1,
            quotes: 0,
          },
        ],
      },
    });

    const expectedAccountValues = [
      1988, 59, 252, 8, 2248, 2404, 10000, 96.3, 5000, 1200, 3000, 2000, 300,
      400, 300, 46, 'total_value', 498, 58, 123456, 42, '', '',
      // The appended TikTok cells: the fixture carries no
      // tiktok section and the mocked collection is
      // unconfigured, so all four stay empty.
      '', '', '', '',
    ];

    beforeEach(() => {
      sheets = {};
      spreadsheet = {
        getSheetByName: (name) => sheets[name] || null,
        insertSheet: (name) => {
          sheets[name] = makeSheet();
          return sheets[name];
        },
      };
      openById = vi.fn(() => spreadsheet);
      global.SpreadsheetApp = { openById };
    });

    it('builds the account row from a snapshot fixture', () => {
      expect(Code.buildSnsHistoryAccountRow_(fixtureSnapshot())).toEqual([
        '2026-11-09T00:00:00.000Z',
        ...expectedAccountValues,
      ]);
    });

    it('builds one media row per recent post from a snapshot fixture', () => {
      expect(Code.buildSnsHistoryMediaRows_(fixtureSnapshot())).toEqual([
        [
          '2026-11-09T00:00:00.000Z',
          'media-reel-1',
          '2026-11-08T03:00:00+0000',
          'REELS',
          'リールのキャプション',
          'https://www.instagram.com/reel/ABC/',
          1000, 900, 50, 5, 3, 7, 8.5, 765,
          'https://example.com/thumb1.jpg', 90.5,
        ],
        [
          '2026-11-09T00:00:00.000Z',
          'media-image-1',
          '2026-11-07T03:00:00+0000',
          'FEED',
          '写真のキャプション',
          'https://www.instagram.com/p/DEF/',
          100, 90, 10, 1, 0, 2, '', '', '', '',
        ],
      ]);
    });

    it('builds daily rows only for days that carry a value', () => {
      // 2026-11-08 is null on both sides in the fixture: it records
      // nothing and is skipped, so the upsert cannot erase a stored
      // value for that date either.
      expect(Code.buildSnsHistoryDailyRows_(fixtureSnapshot())).toEqual([
        ['2026-11-07', 30, 2, '2026-11-09T00:00:00.000Z'],
        ['2026-11-09', 12, '', '2026-11-09T00:00:00.000Z'],
      ]);
      expect(
        Code.buildSnsHistoryDailyRows_({ instagram: { daily_follows: null } })
      ).toEqual([]);
    });

    it('builds one row per Threads post and YouTube video', () => {
      expect(Code.buildSnsHistoryThreadsMediaRows_(fixtureSnapshot())).toEqual([
        [
          '2026-11-09T00:00:00.000Z',
          'th-post-1',
          '2026-11-08T12:00:00Z',
          'TEXT_POST',
          'スレッズの投稿',
          'https://www.threads.net/@freddiefujiwara/post/XYZ/',
          100, 10, 2, 1, 0,
        ],
      ]);
      expect(Code.buildSnsHistoryYouTubeMediaRows_(fixtureSnapshot())).toEqual([
        [
          '2026-11-09T00:00:00.000Z',
          'vid1',
          '2026-11-08T00:00:00Z',
          '川口の歌',
          500, 20, 3, '',
        ],
      ]);
      expect(
        Code.buildSnsHistoryThreadsMediaRows_({ threads: { recent_posts: null } })
      ).toEqual([]);
      expect(
        Code.buildSnsHistoryYouTubeMediaRows_({ youtube: { recent_videos: null } })
      ).toEqual([]);
    });

    it('builds one demographics row per breakdown segment', () => {
      const snapshot = fixtureSnapshot();
      snapshot.instagram.demographics = {
        age_gender: [
          { key: '25-34/F', value: 500 },
          { key: '35-44/M', value: 300 },
        ],
        top_cities: [{ key: 'Kawaguchi, Saitama', value: 800 }],
        top_countries: null,
      };
      expect(Code.buildSnsHistoryDemographicsRows_(snapshot)).toEqual([
        [
          'age_gender|25-34/F',
          'age_gender',
          '25-34/F',
          500,
          '2026-11-09T00:00:00.000Z',
        ],
        [
          'age_gender|35-44/M',
          'age_gender',
          '35-44/M',
          300,
          '2026-11-09T00:00:00.000Z',
        ],
        [
          'city|Kawaguchi, Saitama',
          'city',
          'Kawaguchi, Saitama',
          800,
          '2026-11-09T00:00:00.000Z',
        ],
      ]);
      // A failed breakdown (null) and an empty snapshot both
      // contribute nothing, so stored rows survive an outage.
      expect(
        Code.buildSnsHistoryDemographicsRows_({ instagram: { demographics: null } })
      ).toEqual([]);
      expect(Code.buildSnsHistoryDemographicsRows_({})).toEqual([]);
    });

    it('builds threads account rows only for metrics that came back', () => {
      const snapshot = fixtureSnapshot();
      snapshot.threads.views_30d = 53342;
      snapshot.threads.interactions_30d = {
        total: 808,
        likes: 654,
        replies: 151,
        reposts: 3,
        quotes: null,
      };
      expect(Code.buildSnsHistoryThreadsAccountRows_(snapshot)).toEqual([
        ['views_30d', 53342, '2026-11-09T00:00:00.000Z'],
        ['interactions_total', 808, '2026-11-09T00:00:00.000Z'],
        ['interactions_likes', 654, '2026-11-09T00:00:00.000Z'],
        ['interactions_replies', 151, '2026-11-09T00:00:00.000Z'],
        ['interactions_reposts', 3, '2026-11-09T00:00:00.000Z'],
      ]);
      // The plain fixture carries no Threads detail at all.
      expect(Code.buildSnsHistoryThreadsAccountRows_(fixtureSnapshot())).toEqual([]);
    });

    it('merges rows by key: fresh values win, fresh blanks keep stored values', () => {
      const merged = Code.mergeSnsHistoryRows_(
        [
          ['t1', 'post-1', 100, 5],
          ['t2', 'post-1', 150, ''],
          ['t1', 'post-2', 40, 1],
          ['t0', '', 999, 999],
        ],
        [
          ['t3', 'post-2', '', 7],
          ['t3', 'post-3', 10, 0],
        ],
        1
      );
      expect(merged).toEqual([
        ['t2', 'post-1', 150, 5],
        ['t3', 'post-2', 40, 7],
        ['t3', 'post-3', 10, 0],
      ]);
    });

    it('merges rows by a composite key: every part must match', () => {
      const merged = Code.mergeSnsHistoryRows_(
        [
          ['2026-11-08', '/blog/a', 100, 2],
          ['2026-11-09', '/blog/a', 300, 3],
          ['', '/blog/b', 999, 9],
          ['2026-11-09', '', 999, 9],
        ],
        [
          ['2026-11-08', '/blog/a', 150, ''],
          ['2026-11-08', '/blog/b', 50, 1],
        ],
        [0, 1]
      );
      // The same path on another day is a different row, rows
      // missing either key part are dropped, and a fresh blank
      // keeps the stored value inside the matched row.
      expect(merged).toEqual([
        ['2026-11-08', '/blog/a', 150, 2],
        ['2026-11-09', '/blog/a', 300, 3],
        ['2026-11-08', '/blog/b', 50, 1],
      ]);
    });

    it('normalizes sheet key cells, including coerced dates', () => {
      expect(Code.snsHistoryKeyCell_(' media-1 ')).toBe('media-1');
      expect(Code.snsHistoryKeyCell_(null)).toBe('');
      expect(Code.snsHistoryKeyCell_('')).toBe('');
      // 2026-11-08 15:00 UTC is 2026-11-09 00:00 in Asia/Tokyo.
      expect(
        Code.snsHistoryKeyCell_(new Date('2026-11-08T15:00:00.000Z'))
      ).toBe('2026-11-09');
      expect(
        Code.snsHistoryKeyCell_(new Date('2026-11-08T14:59:59.000Z'))
      ).toBe('2026-11-08');
      // A key stored as a full ISO timestamp cuts back to its
      // calendar day; a date alone is not cut further.
      expect(Code.snsHistoryKeyCell_('2026-11-10T00:00:00.000Z')).toBe(
        '2026-11-10'
      );
      expect(Code.snsHistoryKeyCell_('2026-11-10')).toBe('2026-11-10');
    });

    it('blanks null values and the total when every follower count is null', () => {
      const row = Code.buildSnsHistoryAccountRow_({
        collected_at: '2026-11-09T00:00:00.000Z',
        youtube: { subscribers: null, total_views: null, video_count: null },
        instagram: {
          freddiefujiwara: null,
          anemone_cancer: null,
          interactions_30d: null,
          profile_links_taps_source: null,
        },
        threads: { followers: null },
      });
      expect(row).toHaveLength(Code.SNS_HISTORY_ACCOUNT_COLUMNS.length);
      expect(row[0]).toBe('2026-11-09T00:00:00.000Z');
      expect(row.slice(1)).toEqual(
        Array(Code.SNS_HISTORY_ACCOUNT_COLUMNS.length - 1).fill('')
      );
      expect(Code.buildSnsHistoryMediaRows_({ instagram: { recent_media: null } })).toEqual([]);
    });

    it('does not touch SpreadsheetApp while SNS_HISTORY_SHEET_ID is unset', () => {
      Code.appendSnsHistory_(fixtureSnapshot());
      expect(openById).not.toHaveBeenCalled();

      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      mockYouTubeFull();
      const snapshot = Code.collectSnsCounts();
      expect(snapshot).toBeTruthy();
      expect(store.SNS_COUNTS_SNAPSHOT).toBeTruthy();
      expect(openById).not.toHaveBeenCalled();
    });

    it('appends headers and rows end to end on collectSnsCounts', () => {
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      mockYouTubeFull();

      Code.collectSnsCounts();

      expect(openById).toHaveBeenCalledWith('history-sheet-id');
      expect(sheets.account.rows[0]).toEqual(Code.SNS_HISTORY_ACCOUNT_COLUMNS);
      expect(sheets.account.rows).toHaveLength(2);
      expect(sheets.account.rows[1].slice(1)).toEqual([
        ...expectedAccountValues,
      ]);
      expect(sheets.media.rows[0]).toEqual(Code.SNS_HISTORY_MEDIA_COLUMNS);
      expect(sheets.media.rows).toHaveLength(3);
      expect(sheets.media.rows[1].slice(1, 7)).toEqual([
        'media-reel-1',
        '2026-11-08T03:00:00+0000',
        'REELS',
        'リールのキャプション',
        'https://www.instagram.com/reel/ABC/',
        1000,
      ]);
      // The expanded tabs are created with their headers on the
      // same run, and the mocked upload lands on youtube_media.
      expect(sheets.daily.rows[0]).toEqual(Code.SNS_HISTORY_DAILY_COLUMNS);
      expect(sheets.threads_media.rows[0]).toEqual(
        Code.SNS_HISTORY_THREADS_MEDIA_COLUMNS
      );
      expect(sheets.youtube_media.rows[0]).toEqual(
        Code.SNS_HISTORY_YOUTUBE_MEDIA_COLUMNS
      );
      expect(sheets.youtube_media.rows).toHaveLength(2);
      expect(sheets.youtube_media.rows[1].slice(1)).toEqual([
        'vid1',
        '2026-11-08T00:00:00Z',
        '川口の歌',
        1000,
        50,
        4,
        205,
      ]);
      // The demographics tab lands keyed by breakdown segment;
      // the mocked breakdowns give two age/gender segments, two
      // cities and two countries.
      expect(sheets.ig_demographics.rows[0]).toEqual(
        Code.SNS_HISTORY_DEMOGRAPHICS_COLUMNS
      );
      expect(sheets.ig_demographics.rows).toHaveLength(7);
      expect(sheets.ig_demographics.rows[1].slice(0, 4)).toEqual([
        'age_gender|25-34/F',
        'age_gender',
        '25-34/F',
        500,
      ]);
      expect(sheets.ig_demographics.rows[6].slice(0, 4)).toEqual([
        'country|US',
        'country',
        'US',
        20,
      ]);
      // The Threads account tab: under the graph mock every
      // account metric reads the same total (252), so all six
      // metric rows land, with the interactions total summed.
      expect(sheets.threads_account.rows[0]).toEqual(
        Code.SNS_HISTORY_THREADS_ACCOUNT_COLUMNS
      );
      expect(
        sheets.threads_account.rows.slice(1).map((row) => row.slice(0, 2))
      ).toEqual([
        ['views_30d', 252],
        ['interactions_total', 1008],
        ['interactions_likes', 252],
        ['interactions_replies', 252],
        ['interactions_reposts', 252],
        ['interactions_quotes', 252],
      ]);
    });

    it('keeps account append-only while the key-keyed tabs upsert', () => {
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      Code.appendSnsHistory_(fixtureSnapshot());
      Code.appendSnsHistory_(fixtureSnapshot());
      // account stays a time series: one appended row per collection.
      expect(sheets.account.rows).toHaveLength(3);
      expect(sheets.account.rows[0]).toEqual(Code.SNS_HISTORY_ACCOUNT_COLUMNS);
      expect(sheets.account.rows[1].slice(1)).toEqual([
        ...expectedAccountValues,
      ]);
      expect(sheets.account.rows[2].slice(1)).toEqual([
        ...expectedAccountValues,
      ]);
      // The key-keyed tabs hold one row per key, however often the
      // same post is collected; headers are written once, on creation.
      expect(sheets.media.rows).toHaveLength(3);
      expect(sheets.media.rows[0]).toEqual(Code.SNS_HISTORY_MEDIA_COLUMNS);
      expect(sheets.daily.rows).toHaveLength(3);
      expect(sheets.daily.rows[0]).toEqual(Code.SNS_HISTORY_DAILY_COLUMNS);
      expect(sheets.threads_media.rows).toHaveLength(2);
      expect(sheets.threads_media.rows[0]).toEqual(
        Code.SNS_HISTORY_THREADS_MEDIA_COLUMNS
      );
      expect(sheets.youtube_media.rows).toHaveLength(2);

      const headed = makeSheet();
      headed.rows.push(['preset', 'header']);
      sheets.account = headed;
      sheets.media = makeSheet();
      sheets.media.rows.push(['preset', 'header']);
      Code.appendSnsHistory_(fixtureSnapshot());
      expect(headed.rows).toHaveLength(2);
      expect(headed.rows[0]).toEqual(['preset', 'header']);
      // The upsert writes its rows under an existing header and
      // leaves the header itself untouched.
      expect(sheets.media.rows[0]).toEqual(['preset', 'header']);
      expect(sheets.media.rows).toHaveLength(3);
    });

    it('folds append-era duplicate media rows into one row per post', () => {
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      const media = makeSheet();
      media.rows.push(Code.SNS_HISTORY_MEDIA_COLUMNS.slice());
      const reelRow = (at, views, reach, likes, comments, shares, saves, avg, total) => [
        at,
        'media-reel-1',
        '2026-11-08T03:00:00+0000',
        'REELS',
        'リールのキャプション',
        'https://www.instagram.com/reel/ABC/',
        views, reach, likes, comments, shares, saves, avg, total,
      ];
      // Three stored rows for the same post from the append-only
      // era (the newest one missing its reach), plus a post the
      // fresh fetch no longer returns.
      media.rows.push(reelRow('2026-11-07T00:00:00.000Z', 800, 700, 30, 3, 1, 5, 7.5, 600));
      media.rows.push(reelRow('2026-11-08T00:00:00.000Z', 900, 800, 40, 4, 2, 6, 8, 700));
      media.rows.push(reelRow('2026-11-09T00:00:00.000Z', 950, '', 45, 5, 3, 7, 8.5, 720));
      media.rows.push([
        '2026-11-08T00:00:00.000Z',
        'media-old-1',
        '2026-10-01T03:00:00+0000',
        'FEED',
        '窓の外の投稿',
        'https://www.instagram.com/p/OLD/',
        10, 9, 1, 0, 0, 0, '', '',
      ]);
      sheets.media = media;

      Code.appendSnsHistory_(fixtureSnapshot());

      expect(sheets.media.rows).toEqual([
        Code.SNS_HISTORY_MEDIA_COLUMNS,
        // One row for the reel, carrying the fixture's fresh values.
        [
          '2026-11-09T00:00:00.000Z',
          'media-reel-1',
          '2026-11-08T03:00:00+0000',
          'REELS',
          'リールのキャプション',
          'https://www.instagram.com/reel/ABC/',
          1000, 900, 50, 5, 3, 7, 8.5, 765,
          'https://example.com/thumb1.jpg', 90.5,
        ],
        // The post outside the fresh window survives untouched
        // (padded with empty thumbnail / duration cells).
        [
          '2026-11-08T00:00:00.000Z',
          'media-old-1',
          '2026-10-01T03:00:00+0000',
          'FEED',
          '窓の外の投稿',
          'https://www.instagram.com/p/OLD/',
          10, 9, 1, 0, 0, 0, '', '', '', '',
        ],
        [
          '2026-11-09T00:00:00.000Z',
          'media-image-1',
          '2026-11-07T03:00:00+0000',
          'FEED',
          '写真のキャプション',
          'https://www.instagram.com/p/DEF/',
          100, 90, 10, 1, 0, 2, '', '', '', '',
        ],
      ]);
    });

    it('upserts daily rows by date and keeps days older than the window', () => {
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      const daily = makeSheet();
      daily.rows.push(Code.SNS_HISTORY_DAILY_COLUMNS.slice());
      daily.rows.push(['2026-10-01', 5, 1, '2026-10-02T00:00:00.000Z']);
      daily.rows.push(['2026-11-08', 20, 3, '2026-11-09T00:00:00.000Z']);
      sheets.daily = daily;

      Code.appendSnsHistory_(fixtureSnapshot());

      expect(sheets.daily.rows).toEqual([
        Code.SNS_HISTORY_DAILY_COLUMNS,
        // Older than the 30-day fetch window: stays as stored.
        ['2026-10-01', 5, 1, '2026-10-02T00:00:00.000Z'],
        // The fixture reports 2026-11-08 null on both sides, so the
        // stored values are not erased.
        ['2026-11-08', 20, 3, '2026-11-09T00:00:00.000Z'],
        ['2026-11-07', 30, 2, '2026-11-09T00:00:00.000Z'],
        // Follows only; the missing side stays blank, never 0.
        ['2026-11-09', 12, '', '2026-11-09T00:00:00.000Z'],
      ]);
    });

    it('keeps collectSnsCounts successful when the append throws', () => {
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      openById.mockImplementation(() => {
        throw new Error('drive exploded for history-sheet-id');
      });
      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      mockYouTubeFull();
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const snapshot = Code.collectSnsCounts();
        expect(snapshot.instagram.freddiefujiwara).toBe(1988);
        expect(JSON.parse(store.SNS_COUNTS_SNAPSHOT)).toEqual(snapshot);
        const failures = logSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.startsWith('SNS history append failed:'));
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain('drive exploded');
        expect(failures[0]).not.toContain('history-sheet-id');
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  describe('Blog history append', () => {
    let sheets;
    let spreadsheet;
    let openById;
    let nowSpy;
    let ga4Requests;

    const makeSheet = (name) => {
      const sheet = {
        name: name || '',
        rows: [],
        getName() {
          return sheet.name;
        },
        setName(next) {
          if (sheet.name && sheets[sheet.name] === sheet) {
            delete sheets[sheet.name];
          }
          sheet.name = next;
          sheets[next] = sheet;
        },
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
                out.push(source.slice(col - 1, col - 1 + (numCols || source.length)));
              }
              return out;
            },
          };
        },
        appendRow(row) {
          sheet.rows.push(row.slice());
        },
        deleteRows(position, count) {
          sheet.rows.splice(position - 1, count);
        },
      };
      return sheet;
    };

    const ga4Row = (dimensionValues, metricValues) => ({
      dimensionValues: dimensionValues.map((value) => ({ value })),
      metricValues: metricValues.map((value) => ({ value: String(value) })),
    });

    // Routes the GA4 runReport calls of the blog history by the
    // request body: the by-date totals, the music_play counts,
    // the wv_lcp speed aggregates, the per-path page views, the
    // dimension-less range totals and the channel split.
    const mockGa4Blog = (overrides = {}) => {
      const bodies = {
        totals: [
          ga4Row(['20261108'], [100, 40, 55]),
          ga4Row(['20261109'], [30, 12, 15]),
        ],
        music: [ga4Row(['20261108'], [7])],
        speed: [
          ga4Row(['20261108'], [240000, 100]),
          ga4Row(['20261109'], [5000, 2]),
        ],
        render: [
          ga4Row(['20261108', '/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [30000, 10]),
          ga4Row(['20261108', '/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA別形'], [10000, 10]),
          ga4Row(['20261109', '/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [9000, 3]),
          ga4Row(['20261109', '/', 'トップ'], [5000, 5]),
        ],
        slow: [
          ga4Row(['20261108', '/1abcdefghijklmnopqrstuvwx'], [1]),
          ga4Row(['20261109', '/blog/2abcdefghijklmnopqrstuvwx'], [2]),
          ga4Row(['20261109', '/'], [5]),
        ],
        scroll: [
          ga4Row(['/1abcdefghijklmnopqrstuvwx', '25'], [20]),
          ga4Row(['/blog/1abcdefghijklmnopqrstuvwx', '25'], [5]),
          ga4Row(['/blog/1abcdefghijklmnopqrstuvwx', '50'], [15]),
          ga4Row(['/blog/1abcdefghijklmnopqrstuvwx', '100'], [4]),
          ga4Row(['/blog/2abcdefghijklmnopqrstuvwx', '25'], [3]),
          ga4Row(['/blog/2abcdefghijklmnopqrstuvwx', '10'], [9]),
          ga4Row(['/', '25'], [7]),
        ],
        posts: [
          ga4Row(['/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [10]),
          ga4Row(['/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA別形'], [5]),
          ga4Row(['/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [3]),
          ga4Row(['/', 'トップ'], [999]),
          ga4Row(['/blog/', 'ブログトップ'], [50]),
        ],
        postsDaily: [
          ga4Row(['20261108', '/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [10]),
          ga4Row(['20261108', '/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA別形'], [5]),
          ga4Row(['20261108', '/', 'トップ'], [999]),
          ga4Row(['20261109', '/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [3]),
        ],
        rangeTotals: [ga4Row([], [1000, 300, 500])],
        sources: [
          ga4Row(['Organic Search'], [800]),
          ga4Row(['Direct'], [300]),
        ],
      };
      Object.assign(bodies, overrides);
      fetchHandler = (url, options) => {
        if (!url.includes('analyticsdata.googleapis.com')) {
          throw new Error('unexpected url: ' + url);
        }
        const body = JSON.parse(options.payload);
        ga4Requests.push(body);
        const dimensions = (body.dimensions || []).map((d) => d.name);
        const filterText = JSON.stringify(body.dimensionFilter || {});
        if (filterText.includes('article_scroll')) {
          return res(200, { rows: bodies.scroll });
        }
        if (filterText.includes('article_render_slow')) {
          return res(200, { rows: bodies.slow });
        }
        if (filterText.includes('article_render')) {
          return res(200, { rows: bodies.render });
        }
        if (dimensions.includes('date') && dimensions.includes('pagePath')) {
          return res(200, { rows: bodies.postsDaily });
        }
        if (dimensions.includes('pagePath')) {
          return res(200, { rows: bodies.posts });
        }
        if (dimensions.includes('sessionDefaultChannelGroup')) {
          return res(200, { rows: bodies.sources });
        }
        if (dimensions.length === 0) {
          return res(200, { rows: bodies.rangeTotals });
        }
        if (filterText.includes('music_play')) {
          return res(200, { rows: bodies.music });
        }
        if (filterText.includes('wv_lcp')) {
          return res(200, { rows: bodies.speed });
        }
        return res(200, { rows: bodies.totals });
      };
    };

    beforeEach(() => {
      nowSpy = freezeNowAtNov9();
      sheets = {};
      spreadsheet = {
        getSheetByName: (name) => sheets[name] || null,
        insertSheet: (name) => {
          sheets[name] = makeSheet(name);
          return sheets[name];
        },
      };
      openById = vi.fn(() => spreadsheet);
      global.SpreadsheetApp = { openById };
      ga4Requests = [];
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      store.GA4_PROPERTY_ID = '123456789';
    });

    afterEach(() => {
      nowSpy.mockRestore();
    });

    it('converts GA4 date keys to ISO dates', () => {
      expect(Code.ga4DateKey_('20261109')).toBe('2026-11-09');
      expect(Code.ga4DateKey_('2026-11-09')).toBe('');
      expect(Code.ga4DateKey_(null)).toBe('');
      expect(Code.ga4DateKey_('')).toBe('');
    });

    it('fetches the display window and merges the three reports by date', () => {
      mockGa4Blog();
      const byDate = Code.fetchBlogDailyData_('123456789');
      expect(byDate).toEqual({
        '2026-11-08': {
          views: 100,
          users: 40,
          sessions: 55,
          avg_speed_ms: 2400,
          music_plays: 7,
        },
        '2026-11-09': {
          views: 30,
          users: 12,
          sessions: 15,
          avg_speed_ms: 2500,
          music_plays: null,
        },
      });
      // The totals report asks for the whole display window
      // (28daysAgo..today in JST), so the sheet holds every day
      // the blog tab's daily chart can ask for.
      const totalsBody = ga4Requests.find((body) =>
        (body.metrics || []).some((m) => m.name === 'screenPageViews')
      );
      expect(totalsBody.dateRanges).toEqual([
        { startDate: '2026-10-12', endDate: '2026-11-09' },
      ]);
    });

    it('returns null when the totals report fails, and blanks when only the side reports fail', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogDailyData_('123456789')).toBeNull();

      mockGa4Blog();
      const inner = fetchHandler;
      fetchHandler = (url, options) => {
        const body = JSON.parse(options.payload);
        const filterText = JSON.stringify(body.dimensionFilter || {});
        if (filterText.includes('music_play') || filterText.includes('wv_lcp')) {
          return res(500, { error: { message: 'boom' } });
        }
        return inner(url, options);
      };
      const byDate = Code.fetchBlogDailyData_('123456789');
      expect(byDate['2026-11-08']).toEqual({
        views: 100,
        users: 40,
        sessions: 55,
        avg_speed_ms: null,
        music_plays: null,
      });
    });

    it('builds blog_daily rows oldest first with blanks for missing values', () => {
      const rows = Code.buildBlogDailyRows_(
        {
          '2026-11-09': {
            views: 30,
            users: 12,
            sessions: 15,
            avg_speed_ms: null,
            music_plays: null,
          },
          '2026-11-08': {
            views: 100,
            users: 40,
            sessions: 55,
            avg_speed_ms: 2400,
            music_plays: 7,
          },
        },
        '2026-11-09T03:00:00.000Z'
      );
      expect(rows).toEqual([
        ['2026-11-08', 100, 40, 55, 2400, 7, '2026-11-09T03:00:00.000Z'],
        ['2026-11-09', 30, 12, 15, '', '', '2026-11-09T03:00:00.000Z'],
      ]);
      expect(Code.buildBlogDailyRows_(null, 't')).toEqual([]);
    });

    it('merges split article paths under the canonical /blog/<id>', () => {
      mockGa4Blog();
      const posts = Code.fetchBlogPostsData_('123456789');
      expect(posts).toEqual([
        {
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views_28d: 15,
        },
        {
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          views_28d: 3,
        },
      ]);
      expect(
        Code.buildBlogPostsRows_(posts, '2026-11-09T03:00:00.000Z')
      ).toEqual([
        [
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          15,
          '2026-11-09T03:00:00.000Z',
        ],
        [
          '/blog/2abcdefghijklmnopqrstuvwx',
          '',
          3,
          '2026-11-09T03:00:00.000Z',
        ],
      ]);
      // The window matches the /ga blog tab's default range.
      const postsBody = ga4Requests.find((body) =>
        (body.dimensions || []).some((d) => d.name === 'pagePath')
      );
      expect(postsBody.dateRanges).toEqual([
        { startDate: '28daysAgo', endDate: 'today' },
      ]);
    });

    it('merges daily article views under date + canonical path', () => {
      mockGa4Blog();
      const daily = Code.fetchBlogPostsDailyData_('123456789');
      expect(daily).toEqual([
        {
          date: '2026-11-08',
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views: 15,
        },
        {
          date: '2026-11-09',
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          views: 3,
        },
      ]);
      expect(
        Code.buildBlogPostsDailyRows_(daily, '2026-11-09T03:00:00.000Z')
      ).toEqual([
        [
          '2026-11-08',
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          15,
          '2026-11-09T03:00:00.000Z',
        ],
        [
          '2026-11-09',
          '/blog/2abcdefghijklmnopqrstuvwx',
          '',
          3,
          '2026-11-09T03:00:00.000Z',
        ],
      ]);
      const dailyBody = ga4Requests.find((body) => {
        const dims = (body.dimensions || []).map((d) => d.name);
        return dims.includes('date') && dims.includes('pagePath');
      });
      expect(dailyBody.dateRanges).toEqual([
        { startDate: '2026-11-02', endDate: '2026-11-09' },
      ]);
    });

    it('keeps every page path for blog_pages, articles merged, the rest as-is', () => {
      mockGa4Blog();
      const pages = Code.fetchBlogPagesData_('123456789');
      expect(pages).toEqual([
        { path: '/', title: 'トップ', views_28d: 999 },
        { path: '/blog/', title: 'ブログトップ', views_28d: 50 },
        {
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views_28d: 15,
        },
        { path: '/blog/2abcdefghijklmnopqrstuvwx', title: '', views_28d: 3 },
      ]);
      expect(
        Code.buildBlogPagesRows_(pages, '2026-11-09T03:00:00.000Z')
      ).toEqual([
        ['/', 'トップ', 999, '2026-11-09T03:00:00.000Z'],
        ['/blog/', 'ブログトップ', 50, '2026-11-09T03:00:00.000Z'],
        [
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          15,
          '2026-11-09T03:00:00.000Z',
        ],
        ['/blog/2abcdefghijklmnopqrstuvwx', '', 3, '2026-11-09T03:00:00.000Z'],
      ]);
      expect(Code.canonicalBlogPath_('/1abcdefghijklmnopqrstuvwx')).toBe(
        '/blog/1abcdefghijklmnopqrstuvwx'
      );
      expect(Code.canonicalBlogPath_('/list-of-stuff/')).toBe(
        '/list-of-stuff/'
      );
    });

    it('extracts the article id from the language edition paths', () => {
      const id = '1abcdefghijklmnopqrstuvwx';
      expect(Code.articleIdFromPath_('/blog/en/' + id)).toBe(id);
      expect(Code.articleIdFromPath_('/blog/zh/' + id)).toBe(id);
      expect(Code.articleIdFromPath_('/blog/en/' + id + '/')).toBe(id);
      // The forms that already counted stay exactly as they were.
      expect(Code.articleIdFromPath_('/blog/' + id)).toBe(id);
      expect(Code.articleIdFromPath_('/' + id)).toBe(id);
      // The language indexes and every other non-article path
      // stay out, including a bare /en/<id> (the language
      // segment only counts right after /blog/) and the
      // staging prefix.
      expect(Code.articleIdFromPath_('/blog/en/')).toBe('');
      expect(Code.articleIdFromPath_('/blog/zh/')).toBe('');
      expect(Code.articleIdFromPath_('/blog/en')).toBe('');
      expect(Code.articleIdFromPath_('/en/')).toBe('');
      expect(Code.articleIdFromPath_('/en/' + id)).toBe('');
      expect(Code.articleIdFromPath_('/blog/staging/' + id)).toBe('');
      expect(Code.articleIdFromPath_('/list-of-stuff/')).toBe('');
      expect(Code.articleIdFromPath_('/')).toBe('');
    });

    it('merges the language editions into blog_posts, keeps them raw in blog_pages', () => {
      mockGa4Blog({
        posts: [
          ga4Row(['/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [10]),
          ga4Row(['/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA別形'], [5]),
          ga4Row(['/blog/en/1abcdefghijklmnopqrstuvwx', 'Title A EN'], [7]),
          ga4Row(['/blog/zh/1abcdefghijklmnopqrstuvwx', '記事標題A'], [2]),
          ga4Row(['/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [3]),
          ga4Row(['/', 'トップ'], [999]),
          ga4Row(['/blog/', 'ブログトップ'], [50]),
          ga4Row(['/blog/en/', 'Blog (EN)'], [40]),
        ],
      });
      // blog_posts: all four forms of the article sum into one
      // row; the title still comes from the most-viewed form
      // (the base-relative ja form at 10 views).
      expect(Code.fetchBlogPostsData_('123456789')).toEqual([
        {
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views_28d: 24,
        },
        {
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          views_28d: 3,
        },
      ]);
      // blog_pages: unchanged — the ja forms merge as before
      // while the language editions and their index keep their
      // raw paths for the screen's language breakdown.
      expect(Code.fetchBlogPagesData_('123456789')).toEqual([
        { path: '/', title: 'トップ', views_28d: 999 },
        { path: '/blog/', title: 'ブログトップ', views_28d: 50 },
        { path: '/blog/en/', title: 'Blog (EN)', views_28d: 40 },
        {
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views_28d: 15,
        },
        {
          path: '/blog/en/1abcdefghijklmnopqrstuvwx',
          title: 'Title A EN',
          views_28d: 7,
        },
        {
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          views_28d: 3,
        },
        {
          path: '/blog/zh/1abcdefghijklmnopqrstuvwx',
          title: '記事標題A',
          views_28d: 2,
        },
      ]);
      expect(
        Code.canonicalBlogPath_('/blog/en/1abcdefghijklmnopqrstuvwx')
      ).toBe('/blog/en/1abcdefghijklmnopqrstuvwx');
      expect(
        Code.canonicalBlogPath_('/blog/zh/1abcdefghijklmnopqrstuvwx')
      ).toBe('/blog/zh/1abcdefghijklmnopqrstuvwx');
    });

    it('merges the language editions into blog_posts_daily per day', () => {
      mockGa4Blog({
        postsDaily: [
          ga4Row(['20261108', '/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [10]),
          ga4Row(['20261108', '/blog/en/1abcdefghijklmnopqrstuvwx', 'Title A EN'], [7]),
          ga4Row(['20261108', '/blog/zh/1abcdefghijklmnopqrstuvwx', '記事標題A'], [2]),
          ga4Row(['20261108', '/', 'トップ'], [999]),
          ga4Row(['20261109', '/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [3]),
        ],
      });
      expect(Code.fetchBlogPostsDailyData_('123456789')).toEqual([
        {
          date: '2026-11-08',
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          views: 19,
        },
        {
          date: '2026-11-09',
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          views: 3,
        },
      ]);
    });

    it('sums the language editions into the top articles ranking', () => {
      const row = (path, views) => ({
        dimensionValues: [{ value: path }],
        metricValues: [{ value: String(views) }],
      });
      const id = '1abcdefghijklmnopqrstuvwx';
      expect(
        Code.rankTopArticles_(
          [
            row('/blog/' + id, 10),
            row('/' + id, 1),
            row('/blog/en/' + id, 7),
            row('/blog/zh/' + id, 2),
            row('/blog/2abcdefghijklmnopqrstuvwx', 15),
          ],
          10
        )
      ).toEqual([
        { id, views: 20 },
        { id: '2abcdefghijklmnopqrstuvwx', views: 15 },
      ]);
    });

    it('reads the range totals and the channel split', () => {
      mockGa4Blog();
      const totals = Code.fetchBlogTotalsData_('123456789');
      expect(totals).toEqual({ views: 1000, users: 300, sessions: 500 });
      expect(Code.buildBlogTotalsRows_(totals, '2026-11-09T03:00:00.000Z')).toEqual(
        [['28d', 1000, 300, 500, '2026-11-09T03:00:00.000Z']]
      );
      expect(Code.buildBlogTotalsRows_(null, 't')).toEqual([]);
      const sources = Code.fetchBlogSourcesData_('123456789');
      expect(sources).toEqual([
        { channel: 'Organic Search', views_28d: 800 },
        { channel: 'Direct', views_28d: 300 },
      ]);
      expect(
        Code.buildBlogSourcesRows_(sources, '2026-11-09T03:00:00.000Z')
      ).toEqual([
        ['Organic Search', 800, '2026-11-09T03:00:00.000Z'],
        ['Direct', 300, '2026-11-09T03:00:00.000Z'],
      ]);
    });

    it('returns null for the pages/totals/sources data when the report fails', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogPagesData_('123456789')).toBeNull();
      expect(Code.fetchBlogTotalsData_('123456789')).toBeNull();
      expect(Code.fetchBlogSourcesData_('123456789')).toBeNull();
    });

    it('returns null for the posts data when the report fails', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogPostsData_('123456789')).toBeNull();
    });

    it('merges split article paths per day for the speed data', () => {
      mockGa4Blog();
      const speed = Code.fetchBlogSpeedDailyData_('123456789');
      expect(speed).toEqual([
        {
          date: '2026-11-08',
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          title: '記事タイトルA',
          total_render_ms: 40000,
          samples: 20,
        },
        {
          date: '2026-11-09',
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          title: '',
          total_render_ms: 9000,
          samples: 3,
        },
      ]);
      const renderBody = ga4Requests.find((body) =>
        JSON.stringify(body.dimensionFilter || {}).includes('article_render')
      );
      expect(renderBody.metrics).toEqual([
        { name: 'customEvent:render_ms' },
        { name: 'eventCount' },
      ]);
      expect(renderBody.dimensions).toEqual([
        { name: 'date' },
        { name: 'pagePath' },
        { name: 'pageTitle' },
      ]);
    });

    it('returns null for the speed data when the report fails', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogSpeedDailyData_('123456789')).toBeNull();
    });

    it('builds blog_speed rows with the day, totals and sample counts', () => {
      const rows = Code.buildBlogSpeedRows_(
        [
          {
            date: '2026-11-08',
            path: '/blog/1abcdefghijklmnopqrstuvwx',
            title: '記事タイトルA',
            total_render_ms: 40000,
            samples: 20,
          },
        ],
        '2026-11-09T03:00:00.000Z'
      );
      // No slow count on the entry: the last cell stays empty,
      // which the upsert merge reads as "keep the stored count".
      expect(rows).toEqual([
        [
          '2026-11-08',
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          40000,
          20,
          '2026-11-09T03:00:00.000Z',
          '',
        ],
      ]);
      expect(Code.buildBlogSpeedRows_(null, 't')).toEqual([]);
    });

    it('builds blog_speed rows with the slow count in the last cell', () => {
      const rows = Code.buildBlogSpeedRows_(
        [
          {
            date: '2026-11-08',
            path: '/blog/1abcdefghijklmnopqrstuvwx',
            title: '記事タイトルA',
            total_render_ms: 40000,
            samples: 20,
            slow_count: 1,
          },
        ],
        '2026-11-09T03:00:00.000Z'
      );
      expect(rows).toEqual([
        [
          '2026-11-08',
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          40000,
          20,
          '2026-11-09T03:00:00.000Z',
          1,
        ],
      ]);
    });

    it('merges split article paths per day for the slow counts', () => {
      mockGa4Blog();
      expect(Code.fetchBlogSlowCounts_('123456789')).toEqual({
        '2026-11-08|/blog/1abcdefghijklmnopqrstuvwx': 1,
        '2026-11-09|/blog/2abcdefghijklmnopqrstuvwx': 2,
      });
      const slowBody = ga4Requests.find((body) =>
        JSON.stringify(body.dimensionFilter || {}).includes(
          'article_render_slow'
        )
      );
      expect(slowBody.metrics).toEqual([{ name: 'eventCount' }]);
      expect(slowBody.dimensions).toEqual([
        { name: 'date' },
        { name: 'pagePath' },
      ]);
    });

    it('returns null for the slow counts when the report fails', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogSlowCounts_('123456789')).toBeNull();
    });

    it('pivots the scroll counts by level, merging split article paths', () => {
      mockGa4Blog();
      const scroll = Code.fetchBlogScrollData_('123456789');
      expect(scroll).toEqual([
        {
          path: '/blog/1abcdefghijklmnopqrstuvwx',
          scroll_25: 25,
          scroll_50: 15,
          scroll_75: 0,
          scroll_100: 4,
        },
        {
          path: '/blog/2abcdefghijklmnopqrstuvwx',
          scroll_25: 3,
          scroll_50: 0,
          scroll_75: 0,
          scroll_100: 0,
        },
      ]);
      const scrollBody = ga4Requests.find((body) =>
        JSON.stringify(body.dimensionFilter || {}).includes('article_scroll')
      );
      expect(scrollBody.metrics).toEqual([{ name: 'eventCount' }]);
      expect(scrollBody.dimensions).toEqual([
        { name: 'pagePath' },
        { name: 'customEvent:percent_scrolled' },
      ]);
      expect(scrollBody.dateRanges).toEqual([
        { startDate: '28daysAgo', endDate: 'today' },
      ]);
    });

    it('returns null for the scroll data when the report fails', () => {
      fetchHandler = () => res(500, { error: { message: 'boom' } });
      expect(Code.fetchBlogScrollData_('123456789')).toBeNull();
    });

    it('builds blog_scroll rows with one count per level', () => {
      const rows = Code.buildBlogScrollRows_(
        [
          {
            path: '/blog/1abcdefghijklmnopqrstuvwx',
            scroll_25: 25,
            scroll_50: 15,
            scroll_75: 0,
            scroll_100: 4,
          },
        ],
        '2026-11-09T03:00:00.000Z'
      );
      expect(rows).toEqual([
        [
          '/blog/1abcdefghijklmnopqrstuvwx',
          25,
          15,
          0,
          4,
          '2026-11-09T03:00:00.000Z',
        ],
      ]);
      expect(Code.buildBlogScrollRows_(null, 't')).toEqual([]);
    });

    it('writes the blog_scroll tab end to end', () => {
      mockGa4Blog();
      Code.appendBlogHistory_();
      expect(sheets.blog_scroll.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_SCROLL_COLUMNS
      );
      expect(sheets.blog_scroll.rows).toHaveLength(3);
      expect(sheets.blog_scroll.rows[1].slice(0, 5)).toEqual([
        '/blog/1abcdefghijklmnopqrstuvwx',
        25,
        15,
        0,
        4,
      ]);
      expect(sheets.blog_scroll.rows[2].slice(0, 5)).toEqual([
        '/blog/2abcdefghijklmnopqrstuvwx',
        3,
        0,
        0,
        0,
      ]);
    });

    it('skips the blog_scroll tab when the scroll report fails', () => {
      mockGa4Blog();
      const inner = fetchHandler;
      fetchHandler = (url, options) => {
        const body = JSON.parse(options.payload);
        if (
          JSON.stringify(body.dimensionFilter || {}).includes(
            'article_scroll'
          )
        ) {
          return res(500, { error: { message: 'boom' } });
        }
        return inner(url, options);
      };
      Code.appendBlogHistory_();
      expect(sheets.blog_scroll).toBeUndefined();
      // The other tabs are unaffected by the failed scroll report.
      expect(sheets.blog_posts.rows).toHaveLength(3);
    });

    it('writes the blog_speed tab end to end', () => {
      mockGa4Blog();
      Code.appendBlogHistory_();
      expect(sheets.blog_speed.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_SPEED_COLUMNS
      );
      expect(sheets.blog_speed.rows).toHaveLength(3);
      expect(sheets.blog_speed.rows[1].slice(0, 5)).toEqual([
        '2026-11-08',
        '/blog/1abcdefghijklmnopqrstuvwx',
        '記事タイトルA',
        40000,
        20,
      ]);
      expect(sheets.blog_speed.rows[2].slice(0, 5)).toEqual([
        '2026-11-09',
        '/blog/2abcdefghijklmnopqrstuvwx',
        '',
        9000,
        3,
      ]);
      // The slow counts land in the last cell of each day row.
      expect(sheets.blog_speed.rows[1][6]).toBe(1);
      expect(sheets.blog_speed.rows[2][6]).toBe(2);
    });

    it('keeps the stored slow counts when the slow report fails', () => {
      mockGa4Blog();
      const inner = fetchHandler;
      fetchHandler = (url, options) => {
        const body = JSON.parse(options.payload);
        if (
          JSON.stringify(body.dimensionFilter || {}).includes(
            'article_render_slow'
          )
        ) {
          return res(500, { error: { message: 'boom' } });
        }
        return inner(url, options);
      };
      const stored = makeSheet('blog_speed');
      stored.rows = [
        Code.SNS_HISTORY_BLOG_SPEED_COLUMNS,
        [
          '2026-11-08',
          '/blog/1abcdefghijklmnopqrstuvwx',
          '記事タイトルA',
          30000,
          15,
          '2026-11-08T03:00:00.000Z',
          4,
        ],
      ];
      sheets.blog_speed = stored;
      Code.appendBlogHistory_();
      const row = sheets.blog_speed.rows.find(
        (cells) =>
          cells[0] === '2026-11-08' &&
          cells[1] === '/blog/1abcdefghijklmnopqrstuvwx'
      );
      // The fresh totals replaced the stored ones, but the slow
      // count survived from the stored row.
      expect(row.slice(0, 5)).toEqual([
        '2026-11-08',
        '/blog/1abcdefghijklmnopqrstuvwx',
        '記事タイトルA',
        40000,
        20,
      ]);
      expect(row[6]).toBe(4);
    });

    it('overwrites a stored day when GA4 restates it, keyed by date + path', () => {
      mockGa4Blog();
      Code.appendBlogHistory_();
      mockGa4Blog({
        render: [
          ga4Row(['20261108', '/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA'], [55555, 11]),
          ga4Row(['20261109', '/blog/2abcdefghijklmnopqrstuvwx', '(not set)'], [9000, 3]),
        ],
      });
      Code.appendBlogHistory_();
      // The restated 11-08 row replaced the stored one instead of
      // adding a second row for the same day + article, and the
      // untouched 11-09 row is unchanged.
      expect(sheets.blog_speed.rows).toHaveLength(3);
      expect(sheets.blog_speed.rows[1].slice(0, 5)).toEqual([
        '2026-11-08',
        '/blog/1abcdefghijklmnopqrstuvwx',
        '記事タイトルA',
        55555,
        11,
      ]);
      expect(sheets.blog_speed.rows[2].slice(0, 5)).toEqual([
        '2026-11-09',
        '/blog/2abcdefghijklmnopqrstuvwx',
        '',
        9000,
        3,
      ]);
    });

    it('archives a cumulative blog_speed tab before the first daily write', () => {
      const legacy = makeSheet('blog_speed');
      legacy.rows = [
        Code.SNS_HISTORY_BLOG_SPEED_CUMULATIVE_COLUMNS.slice(),
        ['/blog/1abcdefghijklmnopqrstuvwx', '記事タイトルA', 40000, 20, '2026-11-09T00:00:00.000Z'],
        ['/blog/2abcdefghijklmnopqrstuvwx', '', 9000, 3, '2026-11-09T00:00:00.000Z'],
      ];
      sheets.blog_speed = legacy;
      mockGa4Blog();
      Code.appendBlogHistory_();
      // The cumulative rows moved aside untouched, under the
      // archive tab, and the daily tab holds only daily rows.
      expect(sheets[Code.BLOG_SPEED_CUMULATIVE_TAB]).toBe(legacy);
      expect(legacy.rows).toHaveLength(3);
      expect(legacy.rows[1].slice(0, 4)).toEqual([
        '/blog/1abcdefghijklmnopqrstuvwx',
        '記事タイトルA',
        40000,
        20,
      ]);
      expect(sheets.blog_speed).not.toBe(legacy);
      expect(sheets.blog_speed.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_SPEED_COLUMNS
      );
      expect(sheets.blog_speed.rows).toHaveLength(3);
      // A second collection neither re-archives nor disturbs
      // the archive.
      Code.appendBlogHistory_();
      expect(sheets[Code.BLOG_SPEED_CUMULATIVE_TAB]).toBe(legacy);
      expect(legacy.rows).toHaveLength(3);
      expect(sheets.blog_speed.rows).toHaveLength(3);
    });

    it('writes the blog tabs end to end and upserts on the next run', () => {
      mockGa4Blog();
      Code.appendBlogHistory_();
      expect(openById).toHaveBeenCalledWith('history-sheet-id');
      expect(sheets.blog_daily.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_DAILY_COLUMNS
      );
      expect(sheets.blog_daily.rows).toHaveLength(3);
      expect(sheets.blog_daily.rows[1].slice(0, 6)).toEqual([
        '2026-11-08',
        100,
        40,
        55,
        2400,
        7,
      ]);
      expect(sheets.blog_daily.rows[2].slice(0, 6)).toEqual([
        '2026-11-09',
        30,
        12,
        15,
        2500,
        '',
      ]);
      expect(sheets.blog_posts.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_POSTS_COLUMNS
      );
      expect(sheets.blog_posts.rows).toHaveLength(3);
      // blog_pages keeps every path: header + the four canonical
      // paths of the fixture.
      expect(sheets.blog_pages.rows[0]).toEqual(
        Code.SNS_HISTORY_BLOG_PAGES_COLUMNS
      );
      expect(sheets.blog_pages.rows).toHaveLength(5);
      expect(sheets.blog_pages.rows[1].slice(0, 3)).toEqual([
        '/',
        'トップ',
        999,
      ]);
      // blog_totals holds the single window row.
      expect(sheets.blog_totals.rows).toHaveLength(2);
      expect(sheets.blog_totals.rows[1].slice(0, 4)).toEqual([
        '28d',
        1000,
        300,
        500,
      ]);
      // blog_sources holds one row per channel.
      expect(sheets.blog_sources.rows).toHaveLength(3);
      expect(sheets.blog_sources.rows[1].slice(0, 2)).toEqual([
        'Organic Search',
        800,
      ]);

      Code.appendBlogHistory_();
      // Still one row per key after a second collection.
      expect(sheets.blog_daily.rows).toHaveLength(3);
      expect(sheets.blog_posts.rows).toHaveLength(3);
      expect(sheets.blog_pages.rows).toHaveLength(5);
      expect(sheets.blog_totals.rows).toHaveLength(2);
      expect(sheets.blog_sources.rows).toHaveLength(3);
      expect(sheets.account).toBeUndefined();
    });

    it('does nothing while either property is unset', () => {
      mockGa4Blog();
      delete store.GA4_PROPERTY_ID;
      Code.appendBlogHistory_();
      expect(openById).not.toHaveBeenCalled();
      expect(ga4Requests).toHaveLength(0);

      store.GA4_PROPERTY_ID = '123456789';
      delete store.SNS_HISTORY_SHEET_ID;
      Code.appendBlogHistory_();
      expect(openById).not.toHaveBeenCalled();
      expect(ga4Requests).toHaveLength(0);
    });

    it('keeps the collection successful when the blog write throws', () => {
      mockGa4Blog();
      openById.mockImplementation(() => {
        throw new Error('drive exploded for history-sheet-id');
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        Code.appendBlogHistory_();
        const failures = logSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.startsWith('Blog history append failed:'));
        expect(failures).toHaveLength(1);
        expect(failures[0]).not.toContain('history-sheet-id');
      } finally {
        logSpy.mockRestore();
      }
    });

    it('collectSnsCounts rides the blog history along', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      mockGraphSuccess();
      mockYouTubeFull();
      const graphHandler = fetchHandler;
      mockGa4Blog();
      const ga4Handler = fetchHandler;
      fetchHandler = (url, options) =>
        url.includes('analyticsdata.googleapis.com')
          ? ga4Handler(url, options)
          : graphHandler(url);

      Code.collectSnsCounts();

      expect(sheets.blog_daily.rows).toHaveLength(3);
      expect(sheets.blog_posts.rows).toHaveLength(3);
      expect(sheets.blog_pages.rows).toHaveLength(5);
      expect(sheets.blog_totals.rows).toHaveLength(2);
      expect(sheets.blog_sources.rows).toHaveLength(3);
      expect(sheets.account.rows).toHaveLength(2);
    });
  });

  describe('Smoke records inlet', () => {
    let smokeSheets;
    let smokeSpreadsheet;

    const makeSmokeSheet = () => {
      const sheet = {
        rows: [],
        getRange: (row, col, numRows) => ({
          setValues: (values) => {
            values.forEach((r, i) => {
              sheet.rows[row - 1 + i] = r;
            });
          },
        }),
        getLastRow: () => sheet.rows.length,
      };
      return sheet;
    };

    const post = (body) =>
      Code.doPost({ postData: { contents: JSON.stringify(body) } });

    beforeEach(() => {
      smokeSheets = {};
      smokeSpreadsheet = {
        getSheetByName: (name) => smokeSheets[name] || null,
        insertSheet: (name) => {
          smokeSheets[name] = makeSmokeSheet();
          return smokeSheets[name];
        },
      };
      global.SpreadsheetApp = { openById: vi.fn(() => smokeSpreadsheet) };
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      store.SMOKE_RECORD_TOKEN = 'record-token';
    });

    it('appends a batch to the smoke_records tab, creating the header once', () => {
      post({
        action: 'record_smoke',
        token: 'record-token',
        records: [
          { target: 'https://freddiefujiwara.com/map', kind: 'page', ms: 812.6, ok: true },
          { target: 'blog-prod', kind: 'endpoint', ms: null, ok: false },
        ],
      });
      expect(lastJson()).toEqual({ ok: true, recorded: 2 });
      const rows = smokeSheets.smoke_records.rows;
      expect(rows[0]).toEqual(Code.SMOKE_RECORDS_COLUMNS);
      expect(rows).toHaveLength(3);
      expect(rows[1].slice(1)).toEqual([
        'https://freddiefujiwara.com/map',
        'page',
        813,
        'ok',
      ]);
      expect(rows[2].slice(1)).toEqual(['blog-prod', 'endpoint', '', 'ng']);
      expect(typeof rows[1][0]).toBe('string');

      post({
        action: 'record_smoke',
        token: 'record-token',
        records: [{ target: 'x', kind: 'page', ms: 1, ok: true }],
      });
      expect(smokeSheets.smoke_records.rows).toHaveLength(4);
    });

    it('refuses a wrong token and an unconfigured inlet without writing', () => {
      post({
        action: 'record_smoke',
        token: 'wrong',
        records: [{ target: 'x', kind: 'page', ms: 1, ok: true }],
      });
      expect(lastJson()).toEqual({ ok: false, error: 'invalid token' });
      expect(smokeSheets.smoke_records).toBeUndefined();

      delete store.SMOKE_RECORD_TOKEN;
      post({
        action: 'record_smoke',
        token: 'record-token',
        records: [{ target: 'x', kind: 'page', ms: 1, ok: true }],
      });
      expect(lastJson()).toEqual({
        ok: false,
        error: 'smoke recording is not configured',
      });
      expect(smokeSheets.smoke_records).toBeUndefined();
    });

    it('refuses unknown actions and empty batches', () => {
      post({ action: 'something_else' });
      expect(lastJson()).toEqual({ ok: false, error: 'unknown action' });
      post({ action: 'record_smoke', token: 'record-token', records: [] });
      expect(lastJson()).toEqual({ ok: false, error: 'no records' });
    });
  });

  describe('doGet action=sns_history', () => {
    const HEADER = Code.SNS_HISTORY_ACCOUNT_COLUMNS;

    // A readable stand-in for a Sheets sheet: rows are the raw cell
    // values ('' for empty, Date objects for timestamps).
    const makeReadableSheet = (rows) => ({
      getLastRow: () => rows.length,
      getRange: (row, col, numRows, numCols) => ({
        getValues: () =>
          rows
            .slice(row - 1, row - 1 + numRows)
            .map((r) => r.slice(col - 1, col - 1 + numCols)),
      }),
    });

    const dataRow = (overrides) => {
      const row = Array(HEADER.length).fill('');
      const set = (column, value) => {
        row[HEADER.indexOf(column)] = value;
      };
      set('collected_at', '2026-11-09T00:00:00.000Z');
      set('ig_followers', 1988);
      set('threads_followers', 252);
      set('youtube_subscribers', 8);
      set('total_followers', 2248);
      set('media_count', 2404);
      set('views_30d', 10000);
      set('non_follower_pct', 96.3);
      set('reach_30d', 5000);
      set('interactions_total', 3000);
      set('follows_30d', 180);
      set('unfollows_30d', 30);
      set('yt_total_views', 123456);
      set('x_followers', 321);
      Object.entries(overrides || {}).forEach(([column, value]) =>
        set(column, value)
      );
      return row;
    };

    const serveHistory = (sheet) => {
      store.GA4_PROPERTY_ID = '123456789';
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      global.SpreadsheetApp = {
        openById: vi.fn(() => ({
          getSheetByName: (name) => (name === 'account' ? sheet : null),
        })),
      };
      Code.doGet({
        parameter: { action: 'sns_history', share_token: testShareToken() },
      });
      return lastJson();
    };

    it('returns empty rows while SNS_HISTORY_SHEET_ID is unset', () => {
      store.GA4_PROPERTY_ID = '123456789';
      const openById = vi.fn(() => {
        throw new Error('SpreadsheetApp must not be touched');
      });
      global.SpreadsheetApp = { openById };
      Code.doGet({
        parameter: { action: 'sns_history', share_token: testShareToken() },
      });
      expect(lastJson()).toEqual({ ok: true, action: 'sns_history', rows: [] });
      expect(openById).not.toHaveBeenCalled();
    });

    it('returns empty rows when the account sheet is missing or header-only', () => {
      expect(serveHistory(null).rows).toEqual([]);
      expect(serveHistory(makeReadableSheet([HEADER])).rows).toEqual([]);
    });

    it('converts cells: numbers stay numbers, blanks become null, Dates become ISO strings', () => {
      const sheet = makeReadableSheet([
        HEADER,
        dataRow({
          collected_at: new Date('2026-11-09T06:00:00.000Z'),
          views_30d: '',
          follows_30d: '',
        }),
      ]);
      const json = serveHistory(sheet);
      expect(json.ok).toBe(true);
      expect(json.action).toBe('sns_history');
      expect(json.rows).toEqual([
        {
          collected_at: '2026-11-09T06:00:00.000Z',
          ig_followers: 1988,
          threads_followers: 252,
          youtube_subscribers: 8,
          total_followers: 2248,
          media_count: 2404,
          views_30d: null,
          non_follower_pct: 96.3,
          reach_30d: 5000,
          interactions_total: 3000,
          interactions_likes: null,
          interactions_comments: null,
          interactions_shares: null,
          interactions_saves: null,
          follows_30d: null,
          unfollows_30d: 30,
          yt_total_views: 123456,
          x_followers: 321,
          x_api_balance_usd: null,
        },
      ]);
      // Only the 19 served columns come back: no anemone counts, no
      // taps source, no other sheet columns leak into the response.
      expect(Object.keys(json.rows[0])).toHaveLength(19);
    });

    it('sorts ascending by collected_at and drops timestamp-less rows', () => {
      const sheet = makeReadableSheet([
        HEADER,
        dataRow({ collected_at: '2026-11-09T12:00:00.000Z', ig_followers: 2000 }),
        dataRow({ collected_at: '', ig_followers: 1500 }),
        dataRow({ collected_at: '2026-11-09T00:00:00.000Z', ig_followers: 1988 }),
      ]);
      const json = serveHistory(sheet);
      expect(json.rows.map((row) => row.ig_followers)).toEqual([1988, 2000]);
    });

    it('caps the sns_history read at the newest 6600 rows and downsamples the served rows', () => {
      const rows = [HEADER];
      for (let i = 0; i < 6605; i += 1) {
        const at = new Date(Date.UTC(2026, 0, 1) + i * 3600 * 1000);
        rows.push(dataRow({ collected_at: at.toISOString(), ig_followers: i }));
      }
      const json = serveHistory(makeReadableSheet(rows));
      // The read window starts at row 5; the served payload is
      // downsampled to one representative per JST day outside
      // the trailing seven days (269 days; the first carries
      // row 14, its day's last row inside the window) plus the
      // newest 169 hourly rows.
      expect(json.history_downsampled).toBe(true);
      expect(json.rows).toHaveLength(269 + 169);
      expect(json.rows[0].ig_followers).toBe(14);
      expect(json.rows[437].ig_followers).toBe(6604);
    });

    it('rejects anonymous calls while authentication is configured', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      global.SpreadsheetApp = {
        openById: vi.fn(() => ({ getSheetByName: () => null })),
      };
      Code.doGet({ parameter: { action: 'sns_history' } });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().status).toBe(401);
    });
  });

  describe('Instagram KPIs', () => {
    const graphWithInsights = (insightsHandler) => {
      fetchHandler = (url) => {
        if (url.includes('/insights')) {
          return insightsHandler(url);
        }
        if (url.includes('fields=media_count')) {
          return res(200, { media_count: 2404 });
        }
        if (url.includes('graph.facebook.com')) {
          return res(200, { followers_count: 1988 });
        }
        if (url.includes('graph.threads.net')) {
          return res(200, totalValueBody('followers_count', 252));
        }
        throw new Error('unexpected url: ' + url);
      };
    };

    it('keeps views KPIs null when insights permission is missing', () => {
      store.META_ACCESS_TOKEN = 'basic-only-token';
      graphWithInsights(() =>
        res(400, {
          error: {
            message: '(#10) Application does not have permission for this action',
            code: 10,
          },
        })
      );
      mockYouTube({ items: [{ statistics: { subscriberCount: '8' } }] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.instagram.freddiefujiwara).toBe(1988);
      expect(snapshot.instagram.media_count).toBe(2404);
      expect(snapshot.instagram.views_30d).toBeNull();
      expect(snapshot.instagram.non_follower_pct).toBeNull();
      expect(snapshot.youtube.subscribers).toBe(8);
      expect(snapshot.threads.followers).toBe(252);
    });

    it('records the API error summary in insights_error and logs it', () => {
      store.META_ACCESS_TOKEN = 'basic-only-token';
      graphWithInsights(() =>
        res(400, {
          error: {
            message: '(#10) Application does not have permission for this action',
            code: 10,
            error_subcode: 1234567,
          },
        })
      );
      mockYouTube({ items: [{ statistics: { subscriberCount: '8' } }] });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const snapshot = Code.collectSnsCounts();
        expect(snapshot.instagram.views_30d).toBeNull();
        expect(snapshot.instagram.non_follower_pct).toBeNull();
        expect(snapshot.instagram.insights_error).toContain('HTTP 400');
        expect(snapshot.instagram.insights_error).toContain('code=10');
        expect(snapshot.instagram.insights_error).toContain('subcode=1234567');
        expect(snapshot.instagram.insights_error).toContain(
          'Application does not have permission'
        );
        // The token must never leak into the summary or the log.
        expect(snapshot.instagram.insights_error).not.toContain('basic-only-token');
        const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
        expect(logged).toContain('Instagram insights error:');
        expect(logged).toContain('HTTP 400');
        expect(logged).not.toContain('access_token=');
        expect(JSON.parse(store.SNS_COUNTS_SNAPSHOT).instagram.insights_error).toBe(
          snapshot.instagram.insights_error
        );
      } finally {
        logSpy.mockRestore();
      }
    });

    it('records both errors when the breakdown and daily requests fail differently', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      graphWithInsights((url) => {
        if (url.includes('breakdown=follow_type')) {
          return res(400, { error: { message: 'breakdown unsupported', code: 100 } });
        }
        return res(500, { error: { message: 'internal boom', code: 1 } });
      });
      mockYouTube({ items: [] });
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(kpi.views_30d).toBeNull();
      expect(kpi.non_follower_pct).toBeNull();
      expect(kpi.insights_error).toContain('breakdown: HTTP 400 code=100');
      expect(kpi.insights_error).toContain('breakdown unsupported');
      expect(kpi.insights_error).toContain('daily: HTTP 500 code=1');
      expect(kpi.insights_error).toContain('internal boom');
    });

    it('records a fetch exception without leaking the request URL', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      graphWithInsights(() => {
        throw new Error(
          'Request failed for https://graph.facebook.com/v25.0/x?access_token=meta-token'
        );
      });
      mockYouTube({ items: [] });
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(kpi.views_30d).toBeNull();
      expect(kpi.non_follower_pct).toBeNull();
      expect(kpi.insights_error).toContain('fetch exception');
      expect(kpi.insights_error).not.toContain('access_token');
      expect(kpi.insights_error).not.toContain('meta-token');
    });

    it('falls back to summed daily values when the breakdown is unavailable', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      graphWithInsights((url) => {
        if (url.includes('breakdown=follow_type')) {
          return res(400, { error: { message: 'breakdown unsupported' } });
        }
        return res(200, {
          data: [
            {
              name: 'views',
              period: 'day',
              values: [{ value: 100 }, { value: 250 }, { value: 50 }],
            },
          ],
        });
      });
      mockYouTube({ items: [] });
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(kpi.views_30d).toBe(400);
      expect(kpi.non_follower_pct).toBeNull();
      expect(kpi.insights_error).toContain('used daily totals fallback');
      expect(kpi.insights_error).toContain('breakdown unsupported');
    });

    it('notes the fallback even when the breakdown response is just unusable', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      graphWithInsights((url) => {
        if (url.includes('breakdown=follow_type')) {
          return res(200, { data: [{ name: 'views', period: 'day' }] });
        }
        return res(200, {
          data: [
            {
              name: 'views',
              period: 'day',
              values: [{ value: 10 }, { value: 20 }],
            },
          ],
        });
      });
      mockYouTube({ items: [] });
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(kpi.views_30d).toBe(30);
      expect(kpi.non_follower_pct).toBeNull();
      expect(kpi.insights_error).toBe(
        'follow_type breakdown unavailable; used daily totals fallback'
      );
    });

    it('requests breakdown=follow_type and metric_type=total_value on the daily fallback', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const insightsUrls = [];
      graphWithInsights((url) => {
        insightsUrls.push(url);
        if (url.includes('breakdown=')) {
          return res(400, { error: { message: 'breakdown unsupported', code: 100 } });
        }
        return res(200, {
          data: [{ name: 'views', period: 'day', total_value: { value: 777 } }],
        });
      });
      mockYouTube({ items: [] });
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(insightsUrls).toHaveLength(2);
      expect(insightsUrls[0]).toContain('breakdown=follow_type');
      expect(insightsUrls[1]).not.toContain('breakdown=');
      expect(insightsUrls[1]).toContain('metric_type=total_value');
      // The daily fallback also accepts the total_value response shape.
      expect(kpi.views_30d).toBe(777);
      expect(kpi.non_follower_pct).toBeNull();
      expect(kpi.insights_error).toContain('used daily totals fallback');
    });

    it('parseViewsDailyTotal_ reads the total_value and values[] forms', () => {
      expect(
        Code.parseViewsDailyTotal_({ data: [{ total_value: { value: 42 } }] })
      ).toBe(42);
      expect(
        Code.parseViewsDailyTotal_({
          data: [{ values: [{ value: 1 }, { value: 2 }] }],
        })
      ).toBe(3);
      expect(Code.parseViewsDailyTotal_({ data: [{ name: 'views' }] })).toBeNull();
      expect(Code.parseViewsDailyTotal_(null)).toBeNull();
    });

    it('keeps media_count null when only that request fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = (url) => {
        if (url.includes('fields=media_count')) {
          return res(500, { error: { message: 'boom' } });
        }
        if (url.includes('/insights') && url.includes('breakdown=follow_type')) {
          return res(200, insightsBreakdownBody(370, 9630, 10000));
        }
        if (url.includes('graph.facebook.com')) {
          return res(200, { followers_count: 1988 });
        }
        if (url.includes('graph.threads.net')) {
          return res(200, totalValueBody('followers_count', 252));
        }
        throw new Error('unexpected url: ' + url);
      };
      mockYouTube({ items: [] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.instagram.media_count).toBeNull();
      expect(snapshot.instagram.freddiefujiwara).toBe(1988);
      expect(snapshot.instagram.views_30d).toBe(10000);
      expect(snapshot.instagram.non_follower_pct).toBe(96.3);
    });

    it('rounds the non-follower percentage to one decimal', () => {
      expect(
        Code.parseViewsBreakdown_(insightsBreakdownBody(1, 2, 3))
      ).toEqual({ total: 3, follower: 1, nonFollower: 2 });
      store.META_ACCESS_TOKEN = 'meta-token';
      graphWithInsights(() => res(200, insightsBreakdownBody(1, 2, 3)));
      const kpi = Code.fetchInstagramViewsInsights_();
      expect(kpi.views_30d).toBe(3);
      expect(kpi.non_follower_pct).toBe(66.7);
    });

    it('returns null KPIs without a token and never calls the API', () => {
      expect(Code.fetchInstagramMediaCount_()).toBeNull();
      expect(Code.fetchInstagramViewsInsights_()).toEqual({
        views_30d: null,
        non_follower_pct: null,
        insights_error: null,
      });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('summarizeInsightsError_ formats status, code, subcode and message', () => {
      expect(
        Code.summarizeInsightsError_(
          400,
          JSON.stringify({
            error: { message: 'oops', code: 10, error_subcode: 42 },
          })
        )
      ).toBe('HTTP 400 code=10 subcode=42: oops');
      expect(Code.summarizeInsightsError_(500, 'not json')).toBe('HTTP 500');
      expect(
        Code.summarizeInsightsError_(403, JSON.stringify({ error: {} }))
      ).toBe('HTTP 403');
    });
  });

  describe('token refresh', () => {
    const daysFromNow = (days) =>
      new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

    it('isTokenRefreshDue_ handles missing, invalid and future expiries', () => {
      expect(Code.isTokenRefreshDue_(null)).toBe(true);
      expect(Code.isTokenRefreshDue_('not-a-date')).toBe(true);
      expect(Code.isTokenRefreshDue_(daysFromNow(30))).toBe(false);
      expect(Code.isTokenRefreshDue_(daysFromNow(5))).toBe(true);
    });

    it('does nothing without app credentials', () => {
      store.META_ACCESS_TOKEN = 'token';
      expect(Code.refreshMetaTokenIfNeeded_()).toBe(false);
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('skips the exchange while the token is still fresh', () => {
      store.META_APP_ID = 'app-id';
      store.META_APP_SECRET = 'app-secret';
      store.META_ACCESS_TOKEN = 'token';
      store.META_TOKEN_EXPIRES_AT = daysFromNow(30);
      expect(Code.refreshMetaTokenIfNeeded_()).toBe(false);
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('exchanges a token that is close to expiry and stores the new expiry', () => {
      store.META_APP_ID = 'app-id';
      store.META_APP_SECRET = 'app-secret';
      store.META_ACCESS_TOKEN = 'old-token';
      store.META_TOKEN_EXPIRES_AT = daysFromNow(5);
      let exchangeUrl = '';
      fetchHandler = (url) => {
        exchangeUrl = url;
        return res(200, { access_token: 'new-token', expires_in: 5184000 });
      };
      expect(Code.refreshMetaTokenIfNeeded_()).toBe(true);
      expect(exchangeUrl).toContain('grant_type=fb_exchange_token');
      expect(exchangeUrl).toContain('fb_exchange_token=old-token');
      expect(store.META_ACCESS_TOKEN).toBe('new-token');
      const recorded = Date.parse(store.META_TOKEN_EXPIRES_AT);
      expect(recorded).toBeGreaterThan(Date.now() + 50 * 24 * 60 * 60 * 1000);
    });

    it('refreshes when no expiry is recorded yet', () => {
      store.META_APP_ID = 'app-id';
      store.META_APP_SECRET = 'app-secret';
      store.META_ACCESS_TOKEN = 'old-token';
      fetchHandler = () => res(200, { access_token: 'new-token', expires_in: 5184000 });
      expect(Code.refreshMetaTokenIfNeeded_()).toBe(true);
      expect(store.META_ACCESS_TOKEN).toBe('new-token');
    });

    it('keeps the old token when the exchange fails', () => {
      store.META_APP_ID = 'app-id';
      store.META_APP_SECRET = 'wrong-secret';
      store.META_ACCESS_TOKEN = 'old-token';
      store.META_TOKEN_EXPIRES_AT = daysFromNow(5);
      fetchHandler = () => res(400, { error: { message: 'bad secret' } });
      expect(Code.refreshMetaTokenIfNeeded_()).toBe(false);
      expect(store.META_ACCESS_TOKEN).toBe('old-token');
    });

    it('refreshes the Threads token with th_refresh_token', () => {
      store.META_THREADS_ACCESS_TOKEN = 'old-threads-token';
      store.META_THREADS_TOKEN_EXPIRES_AT = daysFromNow(3);
      let refreshUrl = '';
      fetchHandler = (url) => {
        refreshUrl = url;
        return res(200, { access_token: 'new-threads-token', expires_in: 5184000 });
      };
      expect(Code.refreshThreadsTokenIfNeeded_()).toBe(true);
      expect(refreshUrl).toContain('graph.threads.net/refresh_access_token');
      expect(refreshUrl).toContain('grant_type=th_refresh_token');
      expect(store.META_THREADS_ACCESS_TOKEN).toBe('new-threads-token');
    });

    it('does nothing without a Threads token and keeps it on failure', () => {
      expect(Code.refreshThreadsTokenIfNeeded_()).toBe(false);
      store.META_THREADS_ACCESS_TOKEN = 'old-threads-token';
      store.META_THREADS_TOKEN_EXPIRES_AT = daysFromNow(3);
      fetchHandler = () => res(400, { error: { message: 'expired' } });
      expect(Code.refreshThreadsTokenIfNeeded_()).toBe(false);
      expect(store.META_THREADS_ACCESS_TOKEN).toBe('old-threads-token');
    });
  });

  describe('doGet action=sns_detail', () => {
    const detailSnapshot = {
      collected_at: '2026-11-08T12:00:00.000Z',
      youtube: {
        subscribers: 8,
        total_views: 123456,
        video_count: 42,
        recent_videos: [{ id: 'vid1', title: '川口の歌' }],
        youtube_error: null,
      },
      instagram: {
        freddiefujiwara: 1988,
        reach_30d: 5000,
        demographics: { age_gender: [{ key: '25-34/F', value: 500 }] },
        recent_media: [{ id: 'media-1', views: 1000 }],
      },
      threads: { followers: 252 },
    };

    it('returns the empty detail shape before the first collection', () => {
      store.GA4_PROPERTY_ID = '123456789';
      Code.doGet({
        parameter: { action: 'sns_detail', share_token: testShareToken() },
      });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.action).toBe('sns_detail');
      expect(json.collected_at).toBeNull();
      expect(json.youtube).toEqual({
        subscribers: null,
        total_views: null,
        video_count: null,
        recent_videos: null,
        youtube_error: null,
      });
      expect(json.instagram.interactions_30d).toEqual({
        total: null,
        likes: null,
        comments: null,
        shares: null,
        saves: null,
      });
      expect(json.instagram.demographics).toEqual({
        age_gender: null,
        top_cities: null,
        top_countries: null,
      });
      expect(json.instagram.recent_media).toBeNull();
      expect(json.threads).toEqual({
        followers: null,
        threads_error: null,
        views_30d: null,
        interactions_30d: {
          total: null,
          likes: null,
          replies: null,
          reposts: null,
          quotes: null,
        },
        detail_error: null,
        recent_posts: null,
        posts_error: null,
      });
    });

    it('returns the full stored snapshot, detail included', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      Code.doGet({
        parameter: { action: 'sns_detail', share_token: testShareToken() },
      });
      expect(lastJson()).toEqual(
        Object.assign({ ok: true, action: 'sns_detail' }, detailSnapshot)
      );
    });

    it('serves the overview scope with the top posts kept, trimmed', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      Code.doGet({
        parameter: {
          action: 'sns_detail',
          scope: 'overview',
          share_token: testShareToken(),
        },
      });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.detail_scope).toBe('overview');
      expect(json.youtube.recent_videos).toEqual([{ title: '川口の歌' }]);
      expect(json.instagram.recent_media).toEqual([{ views: 1000 }]);
      expect(json.instagram.reach_30d).toBe(5000);
      expect(json.instagram.demographics).toEqual(
        detailSnapshot.instagram.demographics
      );
      expect(json.threads.followers).toBe(252);
    });

    it('serves a platform scope with only that platform', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      Code.doGet({
        parameter: {
          action: 'sns_detail',
          scope: 'youtube',
          share_token: testShareToken(),
        },
      });
      const json = lastJson();
      expect(json.detail_scope).toBe('youtube');
      expect(json.youtube).toEqual(detailSnapshot.youtube);
      expect('instagram' in json).toBe(false);
      expect('threads' in json).toBe(false);
    });

    it('serves the full payload for an unknown scope', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      Code.doGet({
        parameter: {
          action: 'sns_detail',
          scope: 'everything',
          share_token: testShareToken(),
        },
      });
      expect(lastJson()).toEqual(
        Object.assign({ ok: true, action: 'sns_detail' }, detailSnapshot)
      );
    });

    it('rejects anonymous calls while authentication is configured', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      Code.doGet({ parameter: { action: 'sns_detail' } });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().status).toBe(401);
    });

    it('serves with a valid share token while authentication is configured', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      global.Utilities = {
        computeDigest: vi.fn(() => new Array(32).fill(7)),
        getUuid: vi.fn(() => '12345678-1234-1234-1234-1234567890ab'),
        DigestAlgorithm: { SHA_256: 'SHA_256' },
      };
      const token = Code.issueShareSession_().share_token;
      Code.doGet({ parameter: { action: 'sns_detail', share_token: token } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.action).toBe('sns_detail');
      expect(json.instagram.reach_30d).toBe(5000);
    });

    it('serves with a valid id token while authentication is configured', () => {
      store.GA4_PROPERTY_ID = '123456789';
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      store.SNS_COUNTS_SNAPSHOT = JSON.stringify(detailSnapshot);
      // Local JWT verification: a real RS256 token signed with a
      // disposable key, its public half seeded as GOOGLE_JWKS_JSON,
      // and any UrlFetch treated as a failure. Dummy data only.
      const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      store.GOOGLE_JWKS_JSON = JSON.stringify({
        keys: [{
          ...keyPair.publicKey.export({ format: 'jwk' }),
          kid: 'test-kid-1', alg: 'RS256', use: 'sig',
        }],
      });
      global.Utilities = {
        computeDigest: vi.fn((algo, value) => [
          ...createHash('sha256').update(String(value)).digest(),
        ]),
        getUuid: vi.fn(() => '12345678-1234-1234-1234-1234567890ab'),
        DigestAlgorithm: { SHA_256: 'SHA_256' },
        Charset: { UTF_8: 'UTF_8' },
      };
      const now = Math.floor(Date.now() / 1000);
      const input = Buffer.from(JSON.stringify(
        { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' }
      )).toString('base64url') + '.' + Buffer.from(JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: 'client-id',
        exp: now + 3600,
        iat: now,
        email_verified: 'true',
        email: 'owner@example.com',
        sub: '12345',
      })).toString('base64url');
      const idToken = input + '.' +
        sign('RSA-SHA256', Buffer.from(input), keyPair.privateKey).toString('base64url');
      fetchHandler = (url) => {
        throw new Error('unexpected url: ' + url);
      };
      Code.doGet({ parameter: { action: 'sns_detail', id_token: idToken } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.action).toBe('sns_detail');
      expect(json.youtube.total_views).toBe(123456);
    });
  });

  describe('Instagram account detail', () => {
    let nowSpy;
    beforeEach(() => {
      nowSpy = freezeNowAtNov9();
    });
    afterEach(() => {
      nowSpy.mockRestore();
    });

    const detailHandler = (overrides) => {
      const totals = Object.assign(
        {
          reach: 5000,
          accounts_engaged: 1200,
          total_interactions: 3000,
          likes: 2000,
          comments: 300,
          shares: 400,
          saves: 300,
          profile_links_taps: 46,
        },
        (overrides && overrides.totals) || {}
      );
      fetchHandler = (url) => {
        if (url.includes('metric=follows_and_unfollows') && isDayWindowUrl(url)) {
          return overrides && overrides.daily
            ? overrides.daily(url)
            : res(200, dailyFollowsBodyForUrl(url));
        }
        if (url.includes('metric=follows_and_unfollows')) {
          return overrides && overrides.follows
            ? overrides.follows()
            : res(200, followsBreakdownBody());
        }
        if (url.includes('/insights')) {
          const metric = metricFromUrl(url);
          if (overrides && overrides.errors && overrides.errors[metric]) {
            return overrides.errors[metric]();
          }
          if (metric in totals && totals[metric] !== null) {
            return res(200, totalValueBody(metric, totals[metric]));
          }
          throw new Error('unexpected insights metric: ' + metric);
        }
        throw new Error('unexpected url: ' + url);
      };
    };

    it('collects every metric and the follows split', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler();
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail).toEqual({
        reach_30d: 5000,
        accounts_engaged_30d: 1200,
        interactions_30d: { total: 3000, likes: 2000, comments: 300, shares: 400, saves: 300 },
        profile_links_taps_30d: 46,
        profile_links_taps_source: 'total_value',
        follows_30d: 498,
        unfollows_30d: 58,
        daily_follows: DAILY_FOLLOWS_SERIES,
        daily_follows_missing_days: 0,
        daily_follows_error: null,
        detail_error: null,
      });
    });

    it('nulls only the failed metric and records its error without the token', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        errors: {
          reach: () => res(400, { error: { message: 'metric reach unsupported', code: 100 } }),
        },
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.reach_30d).toBeNull();
      expect(detail.accounts_engaged_30d).toBe(1200);
      expect(detail.interactions_30d.total).toBe(3000);
      expect(detail.follows_30d).toBe(498);
      expect(detail.detail_error).toContain('reach: HTTP 400 code=100');
      expect(detail.detail_error).toContain('metric reach unsupported');
      expect(detail.detail_error).not.toContain('meta-token');
    });

    it('keeps the follows split null when its request fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        follows: () => res(500, { error: { message: 'boom', code: 1 } }),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.follows_30d).toBeNull();
      expect(detail.unfollows_30d).toBeNull();
      expect(detail.reach_30d).toBe(5000);
      expect(detail.detail_error).toContain('follows_and_unfollows: HTTP 500');
    });

    it('returns nulls without a token and never calls the API', () => {
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.reach_30d).toBeNull();
      expect(detail.interactions_30d).toEqual({
        total: null,
        likes: null,
        comments: null,
        shares: null,
        saves: null,
      });
      expect(detail.detail_error).toBeNull();
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('parseFollowsBreakdown_ reads FOLLOWER as follows and NON_FOLLOWER as unfollows', () => {
      // The confirmed production shape: FOLLOWER=498, NON_FOLLOWER=58.
      expect(Code.parseFollowsBreakdown_(followsBreakdownBody())).toEqual({
        follows: 498,
        unfollows: 58,
      });
      expect(Code.parseFollowsBreakdown_(null)).toBeNull();
      expect(Code.parseFollowsBreakdown_({ data: [] })).toBeNull();
    });

    it('parseFollowsBreakdown_ matches the two labels exactly, ignoring case only', () => {
      const bodyWith = (pairs) =>
        totalValueBody('follows_and_unfollows', 0, [
          {
            dimension_keys: ['follow_type'],
            results: pairs.map(([dim, value]) => ({
              dimension_values: [dim],
              value,
            })),
          },
        ]);
      expect(
        Code.parseFollowsBreakdown_(bodyWith([['follower', 10], ['non_follower', 2]]))
      ).toEqual({ follows: 10, unfollows: 2 });
      // Looser readings from before the production diagnosis are gone:
      // only the two confirmed labels count as a split.
      expect(
        Code.parseFollowsBreakdown_(bodyWith([['FOLLOWS', 10], ['UNFOLLOWS', 2]]))
      ).toBeNull();
      expect(
        Code.parseFollowsBreakdown_(bodyWith([['FOLLOW', 10], ['UNFOLLOW', 2]]))
      ).toBeNull();
      expect(
        Code.parseFollowsBreakdown_(bodyWith([['FOLLOWER_FOLLOWS', 7]]))
      ).toBeNull();
      expect(
        Code.parseFollowsBreakdown_(bodyWith([['GAINED', 7], ['LOST', 1]]))
      ).toBeNull();
      expect(
        Code.followsBreakdownLabels_(bodyWith([['GAINED', 7], ['LOST', 1]]))
      ).toEqual(['GAINED', 'LOST']);
      expect(Code.followsBreakdownLabels_(null)).toEqual([]);
      expect(Code.followsBreakdownLabels_({ data: [] })).toEqual([]);
    });

    it('records the observed follows labels when no label matches', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        follows: () =>
          res(
            200,
            totalValueBody('follows_and_unfollows', 8, [
              {
                dimension_keys: ['follow_type'],
                results: [
                  { dimension_values: ['GAINED'], value: 7 },
                  { dimension_values: ['LOST'], value: 1 },
                ],
              },
            ])
          ),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.follows_30d).toBeNull();
      expect(detail.unfollows_30d).toBeNull();
      expect(detail.detail_error).toContain(
        'follows_and_unfollows labels: [GAINED, LOST]'
      );
      expect(detail.detail_error).not.toContain('meta-token');
    });

    it('records a daily failure on daily_follows_error only, leaving the rest of the detail intact', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        daily: () =>
          res(400, { error: { message: 'daily unsupported', code: 100 } }),
        follows: () =>
          res(400, { error: { message: 'totals unsupported', code: 100 } }),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.reach_30d).toBe(5000);
      expect(detail.daily_follows).toBeNull();
      expect(detail.daily_follows_missing_days).toBe(30);
      expect(detail.daily_follows_error).toContain(
        'follows_and_unfollows daily: all 30 days failed'
      );
      expect(detail.daily_follows_error).toContain('HTTP 400');
      expect(detail.daily_follows_error).not.toContain('meta-token');
      // The daily failure stays off detail_error, which reports
      // the totals failure on its own.
      expect(detail.detail_error).toContain('follows_and_unfollows: HTTP 400');
      expect(detail.detail_error).not.toContain('daily');
    });

    it('keeps the series and counts the missing day when only one day fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        daily: (url) =>
          jstDateOfUrl(url) === '2026-11-08'
            ? res(500, { error: { message: 'boom', code: 1 } })
            : res(200, dailyFollowsBodyForUrl(url)),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.daily_follows).toHaveLength(30);
      expect(detail.daily_follows[0]).toEqual({
        date: '2026-10-11',
        follows: 0,
        unfollows: 0,
      });
      expect(detail.daily_follows[28]).toEqual({
        date: '2026-11-08',
        follows: null,
        unfollows: null,
      });
      expect(detail.daily_follows[29]).toEqual({
        date: '2026-11-09',
        follows: 7,
        unfollows: null,
      });
      expect(detail.daily_follows_missing_days).toBe(1);
      expect(detail.daily_follows_error).toBeNull();
      expect(detail.detail_error).toBeNull();
    });

    it('reports the missing breakdown when every day answers without one', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        daily: () => res(200, totalValueBody('follows_and_unfollows', 5)),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.follows_30d).toBe(498);
      expect(detail.daily_follows).toBeNull();
      expect(detail.daily_follows_missing_days).toBe(30);
      expect(detail.daily_follows_error).toContain('all 30 days failed');
      expect(detail.daily_follows_error).toContain('no follow_type breakdown');
      expect(detail.daily_follows_error).not.toContain('meta-token');
      expect(detail.detail_error).toBeNull();
    });

    it('parseInsightsTotalValue_ and parseInsightsDailySum_ read only their own form', () => {
      const both = {
        data: [
          {
            name: 'profile_links_taps',
            period: 'day',
            total_value: { value: 9 },
            values: [{ value: 3 }, { value: 4 }],
          },
        ],
      };
      expect(Code.parseInsightsTotalValue_(both)).toBe(9);
      expect(Code.parseInsightsDailySum_(both)).toBe(7);
      expect(
        Code.parseInsightsTotalValue_({ data: [{ values: [{ value: 1 }] }] })
      ).toBeNull();
      expect(
        Code.parseInsightsDailySum_({ data: [{ total_value: { value: 1 } }] })
      ).toBeNull();
      expect(Code.parseInsightsTotalValue_(null)).toBeNull();
      expect(Code.parseInsightsDailySum_(null)).toBeNull();
    });

    const tapsDetailHandler = ({ firstBody, secondBody }) => {
      const totals = {
        reach: 5000,
        accounts_engaged: 1200,
        total_interactions: 3000,
        likes: 2000,
        comments: 300,
        shares: 400,
        saves: 300,
      };
      const calls = { taps: 0 };
      fetchHandler = (url) => {
        if (url.includes('metric=follows_and_unfollows')) {
          return res(200, followsBreakdownBody());
        }
        if (url.includes('/insights')) {
          const metric = metricFromUrl(url);
          if (metric === 'profile_links_taps') {
            calls.taps += 1;
            return res(200, calls.taps === 1 ? firstBody : secondBody);
          }
          if (metric in totals) {
            return res(200, totalValueBody(metric, totals[metric]));
          }
          throw new Error('unexpected insights metric: ' + metric);
        }
        throw new Error('unexpected url: ' + url);
      };
      return calls;
    };

    it('falls back to the daily sum when the taps total_value is 0', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const calls = tapsDetailHandler({
        firstBody: totalValueBody('profile_links_taps', 0),
        secondBody: {
          data: [
            {
              name: 'profile_links_taps',
              period: 'day',
              values: [{ value: 3 }, { value: 4 }, { value: 0 }],
            },
          ],
        },
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.profile_links_taps_30d).toBe(7);
      expect(detail.profile_links_taps_source).toBe('daily_sum');
      expect(calls.taps).toBe(2);
    });

    it('sums daily values from the first response when its total_value is 0', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const calls = tapsDetailHandler({
        firstBody: {
          data: [
            {
              name: 'profile_links_taps',
              period: 'day',
              total_value: { value: 0 },
              values: [{ value: 5 }, { value: 6 }],
            },
          ],
        },
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.profile_links_taps_30d).toBe(11);
      expect(detail.profile_links_taps_source).toBe('daily_sum');
      expect(calls.taps).toBe(1);
    });

    it('keeps the total_value form when it is positive', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const calls = tapsDetailHandler({
        firstBody: totalValueBody('profile_links_taps', 46),
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.profile_links_taps_30d).toBe(46);
      expect(detail.profile_links_taps_source).toBe('total_value');
      expect(calls.taps).toBe(1);
    });

    it('nulls the taps and records the error when the request fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      detailHandler({
        errors: {
          profile_links_taps: () =>
            res(400, { error: { message: 'taps unsupported', code: 100 } }),
        },
      });
      const detail = Code.fetchInstagramAccountDetail_();
      expect(detail.profile_links_taps_30d).toBeNull();
      expect(detail.profile_links_taps_source).toBeNull();
      expect(detail.detail_error).toContain('profile_links_taps: HTTP 400 code=100');
    });
  });

  describe('Instagram daily follows', () => {
    let nowSpy;
    beforeEach(() => {
      nowSpy = freezeNowAtNov9();
    });
    afterEach(() => {
      nowSpy.mockRestore();
    });

    // Routes only the follows insights URLs: one-day windows get
    // the per-day mock (or the given override), the 30-day totals
    // window gets the totals breakdown.
    const dailyHandler = (dayOverride) => {
      fetchHandler = (url) => {
        if (url.includes('metric=follows_and_unfollows')) {
          if (isDayWindowUrl(url)) {
            return dayOverride
              ? dayOverride(url)
              : res(200, dailyFollowsBodyForUrl(url));
          }
          return res(200, followsBreakdownBody());
        }
        throw new Error('unexpected url: ' + url);
      };
    };

    it('jstDateKey_ reads the Asia/Tokyo calendar date of an instant', () => {
      // 2026-11-09 12:00 JST.
      expect(Code.jstDateKey_(Date.parse('2026-11-09T03:00:00.000Z'))).toBe(
        '2026-11-09'
      );
      // 2026-11-09 23:59:59 JST is still the 9th; one second
      // later the JST date rolls over.
      expect(Code.jstDateKey_(Date.parse('2026-11-09T14:59:59.000Z'))).toBe(
        '2026-11-09'
      );
      expect(Code.jstDateKey_(Date.parse('2026-11-09T15:00:00.000Z'))).toBe(
        '2026-11-10'
      );
    });

    it('jstDayWindowSec_ spans exactly one JST calendar day', () => {
      const startSec = Date.parse('2026-11-09T00:00:00+09:00') / 1000;
      expect(Code.jstDayWindowSec_('2026-11-09')).toEqual({
        since: startSec,
        until: startSec + 24 * 60 * 60 - 1,
      });
      expect(Code.jstDayWindowSec_('not-a-date')).toBeNull();
    });

    it('dailyFollowsDateKeys_ lists the 30 JST days ending today, ascending', () => {
      const keys = Code.dailyFollowsDateKeys_(
        Date.parse('2026-11-09T03:00:00.000Z')
      );
      expect(keys).toHaveLength(30);
      expect(keys[0]).toBe('2026-10-11');
      expect(keys[29]).toBe('2026-11-09');
      expect(keys).toEqual(keys.slice().sort());
    });

    it('fetchInstagramDailyFollowsDay_ reads one day and asks for its JST window', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const urls = [];
      fetchHandler = (url) => {
        urls.push(url);
        return res(200, followsDayBody({ follows: 12, unfollows: 1 }));
      };
      const day = Code.fetchInstagramDailyFollowsDay_(
        '2026-11-08',
        'meta-token'
      );
      expect(day).toEqual({ follows: 12, unfollows: 1, error: null });
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('metric=follows_and_unfollows');
      expect(urls[0]).toContain('metric_type=total_value');
      expect(urls[0]).toContain('breakdown=follow_type');
      expect(urls[0]).toContain(
        'since=' + Date.parse('2026-11-08T00:00:00+09:00') / 1000
      );
      expect(urls[0]).toContain(
        'until=' + (Date.parse('2026-11-08T00:00:00+09:00') / 1000 + 86399)
      );
    });

    it('fetchInstagramDailyFollowsDay_ keeps an unreported side null and summarises failures', () => {
      fetchHandler = () =>
        res(200, followsDayBody({ follows: 7, unfollows: null }));
      expect(Code.fetchInstagramDailyFollowsDay_('2026-11-09', 'meta-token')).toEqual({
        follows: 7,
        unfollows: null,
        error: null,
      });
      fetchHandler = () =>
        res(400, { error: { message: 'daily unsupported', code: 100 } });
      const failed = Code.fetchInstagramDailyFollowsDay_(
        '2026-11-09',
        'meta-token'
      );
      expect(failed.follows).toBeNull();
      expect(failed.unfollows).toBeNull();
      expect(failed.error).toContain('HTTP 400 code=100');
      expect(failed.error).not.toContain('meta-token');
    });

    it('fetchInstagramDailyFollows_ builds the 30-day series one day at a time', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      let dayRequests = 0;
      dailyHandler((url) => {
        dayRequests += 1;
        return res(200, dailyFollowsBodyForUrl(url));
      });
      const fetched = Code.fetchInstagramDailyFollows_();
      expect(dayRequests).toBe(30);
      expect(fetched).toEqual({
        series: DAILY_FOLLOWS_SERIES,
        missing_days: 0,
        error: null,
      });
    });

    it('does not send a request for an invalid date and reports unknown labels', () => {
      expect(Code.fetchInstagramDailyFollowsDay_('2026-02-30', 'meta-token')).toEqual({
        follows: null, unfollows: null, error: 'invalid date: 2026-02-30'
      });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      fetchHandler = () => res(200, {
        data: [{ total_value: { breakdowns: [{
          dimension_keys: ['follow_type'],
          results: [{ dimension_values: ['UNKNOWN'], value: 5 }]
        }] } }]
      });
      expect(Code.fetchInstagramDailyFollowsDay_('2026-11-09', 'meta-token').error)
        .toContain('labels: [UNKNOWN]');
    });

    it('uses exactly 76 requests in a healthy full 24-hour JST day', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      dailyHandler();
      for (let hour = 0; hour < 24; hour++) {
        nowSpy.mockReturnValue(Date.parse('2026-11-09T00:00:00+09:00') + hour * 3600000);
        expect(Code.fetchInstagramDailyFollows_().series).toEqual(DAILY_FOLLOWS_SERIES);
      }
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(76);
    });

    it('refreshes only the two newest days after the first run of a JST day', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const calls = [];
      dailyHandler((url) => {
        calls.push(jstDateOfUrl(url));
        return res(200, dailyFollowsBodyForUrl(url));
      });
      const first = Code.fetchInstagramDailyFollows_();
      expect(calls).toHaveLength(30);
      calls.length = 0;
      expect(Code.fetchInstagramDailyFollows_()).toEqual(first);
      expect(calls).toEqual(['2026-11-08', '2026-11-09']);
      const cache = JSON.parse(store.INSTAGRAM_DAILY_FOLLOWS_CACHE_V1);
      expect(cache.today).toBe('2026-11-09');
      expect(Object.keys(cache.days)).toHaveLength(28);
      expect(cache.days['2026-11-07']).toEqual([12, 1]);
      expect(cache.days['2026-11-08']).toBeUndefined();
      expect(JSON.stringify(cache).length).toBeLessThan(9000);
      calls.length = 0;
      for (let hour = 1; hour <= 11; hour++) {
        nowSpy.mockReturnValue(Date.parse('2026-11-09T03:00:00Z') + hour * 3600000);
        Code.fetchInstagramDailyFollows_();
      }
      expect(calls).toHaveLength(22);
      nowSpy.mockReturnValue(Date.parse('2026-11-09T15:00:00Z'));
      calls.length = 0;
      const next = Code.fetchInstagramDailyFollows_();
      expect(calls).toHaveLength(30);
      expect(next.series[0].date).toBe('2026-10-12');
      expect(next.series[29].date).toBe('2026-11-10');
      expect(JSON.parse(store.INSTAGRAM_DAILY_FOLLOWS_CACHE_V1).today).toBe('2026-11-10');
    });

    it('retries only historical failures, then caches their recovered values', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const calls = [];
      let fail = true;
      dailyHandler((url) => {
        const date = jstDateOfUrl(url);
        calls.push(date);
        return fail && date === '2026-11-05'
          ? res(500, { error: { message: 'temporary', code: 1 } })
          : res(200, dailyFollowsBodyForUrl(url));
      });
      expect(Code.fetchInstagramDailyFollows_().missing_days).toBe(1);
      calls.length = 0;
      fail = false;
      expect(Code.fetchInstagramDailyFollows_().missing_days).toBe(0);
      expect(calls).toEqual(['2026-11-05', '2026-11-08', '2026-11-09']);
      calls.length = 0;
      expect(Code.fetchInstagramDailyFollows_().series).toEqual(DAILY_FOLLOWS_SERIES);
      expect(calls).toEqual(['2026-11-08', '2026-11-09']);
    });

    it('does not treat missing or invalid cached values as zero', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      store.INSTAGRAM_DAILY_FOLLOWS_CACHE_V1 = JSON.stringify({
        today: '2026-11-09', days: {
          '2026-10-11': [null, null], '2026-10-12': ['0', 0],
          '2026-10-13': [0], '2026-10-14': [null, 0]
        }
      });
      const calls = [];
      dailyHandler((url) => {
        calls.push(jstDateOfUrl(url));
        return res(200, dailyFollowsBodyForUrl(url));
      });
      const result = Code.fetchInstagramDailyFollows_();
      expect(calls).toHaveLength(29);
      expect(calls).not.toContain('2026-10-14');
      expect(result.series[3]).toEqual({ date: '2026-10-14', follows: null, unfollows: 0 });
    });

    it('falls back to live collection when persistent cache storage fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      store.INSTAGRAM_DAILY_FOLLOWS_CACHE_V1 = '{broken';
      const original = global.PropertiesService.getScriptProperties;
      global.PropertiesService.getScriptProperties = () => ({
        ...original(),
        setProperty: (key, value) => {
          if (key === 'INSTAGRAM_DAILY_FOLLOWS_CACHE_V1') throw new Error('unavailable');
          original().setProperty(key, value);
        }
      });
      dailyHandler();
      expect(Code.fetchInstagramDailyFollows_().series).toEqual(DAILY_FOLLOWS_SERIES);
      expect(Code.fetchInstagramDailyFollows_().series).toEqual(DAILY_FOLLOWS_SERIES);
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(60);
    });

    it('fetchInstagramDailyFollows_ counts a failed day as missing without failing the series', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      dailyHandler((url) =>
        jstDateOfUrl(url) === '2026-11-05'
          ? res(500, { error: { message: 'boom', code: 1 } })
          : res(200, dailyFollowsBodyForUrl(url))
      );
      const fetched = Code.fetchInstagramDailyFollows_();
      expect(fetched.error).toBeNull();
      expect(fetched.missing_days).toBe(1);
      expect(fetched.series).toHaveLength(30);
      expect(fetched.series[25]).toEqual({
        date: '2026-11-05',
        follows: null,
        unfollows: null,
      });
      expect(fetched.series[29]).toEqual({
        date: '2026-11-09',
        follows: 7,
        unfollows: null,
      });
    });

    it('fetchInstagramDailyFollows_ gives up only when every day fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      dailyHandler(() =>
        res(500, { error: { message: 'boom', code: 1 } })
      );
      const fetched = Code.fetchInstagramDailyFollows_();
      expect(fetched.series).toBeNull();
      expect(fetched.missing_days).toBe(30);
      expect(fetched.error).toContain('all 30 days failed');
      expect(fetched.error).toContain('HTTP 500');
      expect(fetched.error).not.toContain('meta-token');
    });

    it('fetchInstagramDailyFollows_ stays silent without a token', () => {
      const fetched = Code.fetchInstagramDailyFollows_();
      expect(fetched).toEqual({ series: null, missing_days: 0, error: null });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });
  });

  describe('Instagram demographics', () => {
    it('sorts rows, slices the top 10 and falls back to the age-only breakdown', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const cities = Array.from({ length: 12 }, (_, i) => ({
        dimension_values: ['City' + (i + 1)],
        value: 120 - i * 10,
      }));
      fetchHandler = (url) => {
        if (url.includes('breakdown=age,gender')) {
          return res(400, { error: { message: 'single breakdown only', code: 100 } });
        }
        if (url.includes('breakdown=age')) {
          return res(
            200,
            demographicsBody(
              ['age'],
              [
                { dimension_values: ['18-24'], value: 300 },
                { dimension_values: ['25-34'], value: 500 },
              ]
            )
          );
        }
        if (url.includes('breakdown=city')) {
          return res(200, demographicsBody(['city'], cities));
        }
        if (url.includes('breakdown=country')) {
          return res(400, { error: { message: 'country unavailable', code: 100 } });
        }
        throw new Error('unexpected url: ' + url);
      };
      const { demographics, error } = Code.fetchInstagramDemographics_();
      expect(demographics.age_gender).toEqual([
        { key: '25-34', value: 500 },
        { key: '18-24', value: 300 },
      ]);
      expect(demographics.top_cities).toHaveLength(10);
      expect(demographics.top_cities[0]).toEqual({ key: 'City1', value: 120 });
      expect(demographics.top_cities[9]).toEqual({ key: 'City10', value: 30 });
      expect(demographics.top_countries).toBeNull();
      expect(error).toContain('demographics(top_countries)');
      expect(error).toContain('country unavailable');
      expect(error).not.toContain('age_gender');
    });

    it('returns null lists without a token and never calls the API', () => {
      const { demographics, error } = Code.fetchInstagramDemographics_();
      expect(demographics).toEqual({
        age_gender: null,
        top_cities: null,
        top_countries: null,
      });
      expect(error).toBeNull();
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('parseDemographicsBreakdown_ requires the requested dimensions', () => {
      const body = demographicsBody(
        ['age'],
        [{ dimension_values: ['25-34'], value: 500 }]
      );
      expect(Code.parseDemographicsBreakdown_(body, ['age'])).toEqual([
        { key: '25-34', value: 500 },
      ]);
      expect(Code.parseDemographicsBreakdown_(body, ['city'])).toBeNull();
      expect(Code.parseDemographicsBreakdown_(null, ['age'])).toBeNull();
    });
  });

  describe('Instagram recent media', () => {
    const reel = MEDIA_LIST[0];
    const image = MEDIA_LIST[1];

    it('builds entries with insights, converts watch time and keeps the full caption', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const longCaption = 'あ'.repeat(100);
      fetchHandler = (url) => {
        if (url.includes('/media?')) {
          return res(200, { data: [Object.assign({}, reel, { caption: longCaption })] });
        }
        if (url.includes('media-reel-1/insights')) {
          return res(
            200,
            mediaInsightsBody([
              ['views', 1000],
              ['reach', 900],
              ['likes', 50],
              ['comments', 5],
              ['shares', 3],
              ['saved', 7],
              ['total_interactions', 65],
              ['ig_reels_avg_watch_time', 8500],
              ['ig_reels_video_view_total_time', 765432],
            ])
          );
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_media, media_error } = Code.fetchInstagramRecentMedia_();
      expect(media_error).toBeNull();
      expect(recent_media).toHaveLength(1);
      expect(recent_media[0].caption).toHaveLength(100);
      expect(recent_media[0]).toEqual({
        id: 'media-reel-1',
        type: 'REELS',
        posted_at: '2026-11-08T03:00:00+0000',
        caption: longCaption,
        permalink: 'https://www.instagram.com/reel/ABC/',
        thumbnail_url: 'https://example.com/thumb1.jpg',
        views: 1000,
        reach: 900,
        likes: 50,
        comments: 5,
        shares: 3,
        saves: 7,
        avg_watch_sec: 8.5,
        total_watch_sec: 765,
        duration_sec: null,
      });
    });

    it('caps a pathological caption at 2000 characters', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const hugeCaption = 'あ'.repeat(2500);
      fetchHandler = (url) => {
        if (url.includes('/media?')) {
          return res(200, { data: [Object.assign({}, reel, { caption: hugeCaption })] });
        }
        if (url.includes('media-reel-1/insights')) {
          return res(200, mediaInsightsBody([['likes', 1]]));
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_media } = Code.fetchInstagramRecentMedia_();
      expect(recent_media).toHaveLength(1);
      expect(recent_media[0].caption).toHaveLength(2000);
      expect(recent_media[0].caption).toBe(hugeCaption.slice(0, 2000));
    });

    it('retries with fewer metrics when the full set is rejected', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = (url) => {
        if (url.includes('/media?')) {
          return res(200, { data: [image] });
        }
        if (url.includes('media-image-1/insights')) {
          if (url.includes('metric=views')) {
            return res(400, { error: { message: 'views unsupported', code: 100 } });
          }
          return res(
            200,
            mediaInsightsBody([
              ['reach', 90],
              ['likes', 10],
              ['comments', 1],
              ['saved', 2],
              ['total_interactions', 13],
            ])
          );
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_media, media_error } = Code.fetchInstagramRecentMedia_();
      expect(media_error).toBeNull();
      expect(recent_media[0].views).toBeNull();
      expect(recent_media[0].reach).toBe(90);
      expect(recent_media[0].saves).toBe(2);
      expect(recent_media[0].likes).toBe(10);
    });

    it('keeps numbers null and reports when every attempt fails for a post', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = (url) => {
        if (url.includes('/media?')) {
          return res(200, { data: [image] });
        }
        if (url.includes('/insights')) {
          return res(400, { error: { message: 'insights unavailable', code: 100 } });
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_media, media_error } = Code.fetchInstagramRecentMedia_();
      expect(recent_media).toHaveLength(1);
      expect(recent_media[0].views).toBeNull();
      expect(recent_media[0].likes).toBeNull();
      expect(media_error).toContain('1 of 1 media insights failed');
      expect(media_error).toContain('HTTP 400');
      expect(media_error).not.toContain('meta-token');
    });

    it('returns null when the media list itself fails', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = () => res(400, { error: { message: 'bad token', code: 190 } });
      const { recent_media, media_error } = Code.fetchInstagramRecentMedia_();
      expect(recent_media).toBeNull();
      expect(media_error).toContain('media list: HTTP 400 code=190');
    });

    it('returns nulls without a token and never calls the API', () => {
      expect(Code.fetchInstagramRecentMedia_()).toEqual({
        recent_media: null,
        media_error: null,
      });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('parseMediaInsights_ maps saved and converts milliseconds to seconds', () => {
      expect(
        Code.parseMediaInsights_({
          data: [
            { name: 'saved', values: [{ value: 3 }] },
            { name: 'ig_reels_avg_watch_time', values: [{ value: 12345 }] },
            { name: 'ig_reels_video_view_total_time', values: [{ value: 999 }] },
            { name: 'total_interactions', values: [{ value: 10 }] },
          ],
        })
      ).toEqual({ saves: 3, avg_watch_sec: 12.3, total_watch_sec: 1 });
      expect(Code.parseMediaInsights_(null)).toEqual({});
    });
  });

  describe('Media duration (mvhd)', () => {
    const reel = MEDIA_LIST[0];
    const u32be = (n) => [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ];
    const asciiBytes = (text) => [...text].map((ch) => ch.charCodeAt(0));

    // A synthetic mvhd box: size, 'mvhd', then the versioned
    // body (timestamps, timescale, duration).
    const mvhdBox = (version, timescale, duration) => {
      const body =
        version === 1
          ? [
              1, 0, 0, 0,
              ...u32be(0), ...u32be(0),
              ...u32be(0), ...u32be(0),
              ...u32be(timescale),
              ...u32be(Math.floor(duration / 4294967296)),
              ...u32be(duration % 4294967296),
            ]
          : [
              0, 0, 0, 0,
              ...u32be(0), ...u32be(0),
              ...u32be(timescale), ...u32be(duration),
            ];
      return [...u32be(body.length + 8), ...asciiBytes('mvhd'), ...body];
    };

    // ftyp, then filler bytes (mdat payload), then moov > mvhd.
    const mp4WithMvhd = (mvhd, fillerBytes) => [
      ...u32be(24), ...asciiBytes('ftyp'), ...asciiBytes('isom'),
      ...u32be(0), ...asciiBytes('isom'), ...asciiBytes('iso2'),
      ...new Array(fillerBytes || 0).fill(0),
      ...u32be(mvhd.length + 8), ...asciiBytes('moov'), ...mvhd,
    ];

    // A synthetic mehd box: size, 'mehd', version/flags, then
    // the duration at 32 bits (version 0) or 64 bits (v1).
    const mehdBox = (version, duration) => {
      const body =
        version === 1
          ? [
              1, 0, 0, 0,
              ...u32be(Math.floor(duration / 4294967296)),
              ...u32be(duration % 4294967296),
            ]
          : [0, 0, 0, 0, ...u32be(duration)];
      return [...u32be(body.length + 8), ...asciiBytes('mehd'), ...body];
    };

    // ftyp, filler, then moov > mvhd + mvex > mehd (the
    // fragmented layout). A null mehd leaves mvex out entirely.
    const mp4WithHeaders = (mvhd, mehd, fillerBytes) => {
      const mvex = mehd
        ? [...u32be(mehd.length + 8), ...asciiBytes('mvex'), ...mehd]
        : [];
      const moovBody = [...mvhd, ...mvex];
      return [
        ...u32be(24), ...asciiBytes('ftyp'), ...asciiBytes('isom'),
        ...u32be(0), ...asciiBytes('isom'), ...asciiBytes('iso2'),
        ...new Array(fillerBytes || 0).fill(0),
        ...u32be(moovBody.length + 8), ...asciiBytes('moov'), ...moovBody,
      ];
    };

    const binRes = (status, bytes) => ({
      getResponseCode: () => status,
      getContent: () => bytes,
      getContentText: () => '',
    });

    it('parses a version 0 mvhd', () => {
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      expect(Code.parseMp4DurationSec_(bytes)).toBe(90.5);
    });

    it('parses a version 1 mvhd (64-bit duration)', () => {
      const bytes = mp4WithMvhd(mvhdBox(1, 90000, 90000 * 12 + 27000), 64);
      expect(Code.parseMp4DurationSec_(bytes)).toBe(12.3);
    });

    it('finds mvhd when moov sits behind a large mdat', () => {
      const bytes = mp4WithMvhd(mvhdBox(0, 600, 600 * 45), 600 * 1024);
      expect(Code.parseMp4DurationSec_(bytes)).toBe(45);
    });

    it('parses signed bytes, as Apps Script hands them back', () => {
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64).map((b) =>
        b > 127 ? b - 256 : b
      );
      expect(Code.parseMp4DurationSec_(bytes)).toBe(90.5);
    });

    it('returns null without a plausible mvhd', () => {
      expect(Code.parseMp4DurationSec_(null)).toBeNull();
      expect(Code.parseMp4DurationSec_([])).toBeNull();
      expect(
        Code.parseMp4DurationSec_(mp4WithMvhd([], 128))
      ).toBeNull();
      // An mvhd with a zero timescale is a false hit, not a length.
      expect(
        Code.parseMp4DurationSec_(mp4WithMvhd(mvhdBox(0, 0, 1000), 64))
      ).toBeNull();
      // An unknown mvhd version is skipped the same way.
      const badVersion = mvhdBox(0, 1000, 5000);
      badVersion[8] = 3;
      expect(
        Code.parseMp4DurationSec_(mp4WithMvhd(badVersion, 64))
      ).toBeNull();
    });

    it('falls back to a version 0 mehd when the mvhd duration is 0', () => {
      const bytes = mp4WithHeaders(mvhdBox(0, 1000, 0), mehdBox(0, 90500), 64);
      expect(Code.parseMp4DurationSec_(bytes)).toBe(90.5);
    });

    it('falls back to a version 1 mehd (64-bit duration)', () => {
      const bytes = mp4WithHeaders(
        mvhdBox(0, 90000, 0),
        mehdBox(1, 4294967296 + 90000 * 10),
        64
      );
      expect(Code.parseMp4DurationSec_(bytes)).toBe(47731.9);
    });

    it('prefers a positive mvhd duration over mehd', () => {
      const bytes = mp4WithHeaders(
        mvhdBox(0, 1000, 90500),
        mehdBox(0, 5000),
        64
      );
      expect(Code.parseMp4DurationSec_(bytes)).toBe(90.5);
    });

    it('returns null when the mvhd duration is 0 and there is no mehd', () => {
      const bytes = mp4WithHeaders(mvhdBox(0, 1000, 0), null, 64);
      expect(Code.parseMp4DurationSec_(bytes)).toBeNull();
    });

    it('finds mehd even when mvex precedes mvhd inside moov', () => {
      const mehd = mehdBox(0, 90500);
      const mvex = [
        ...u32be(mehd.length + 8), ...asciiBytes('mvex'), ...mehd,
      ];
      const moovBody = [...mvex, ...mvhdBox(0, 1000, 0)];
      const bytes = [
        ...u32be(24), ...asciiBytes('ftyp'), ...asciiBytes('isom'),
        ...u32be(0), ...asciiBytes('isom'), ...asciiBytes('iso2'),
        ...new Array(64).fill(0),
        ...u32be(moovBody.length + 8), ...asciiBytes('moov'), ...moovBody,
      ];
      expect(Code.parseMp4DurationSec_(bytes)).toBe(90.5);
    });

    it('inspects the raw mvhd / mehd fields', () => {
      const bytes = mp4WithHeaders(mvhdBox(0, 1000, 0), mehdBox(1, 12300), 64);
      expect(Code.inspectMp4Headers_(bytes)).toEqual({
        mvhd: { version: 0, timescale: 1000, duration: 0 },
        mehd: { version: 1, duration: 12300 },
      });
      expect(Code.inspectMp4Headers_(null)).toEqual({
        mvhd: null,
        mehd: null,
      });
    });

    it('debugMediaDuration logs the probe diagnosis for one media', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithHeaders(mvhdBox(0, 1000, 0), mehdBox(0, 90500), 64);
      fetchHandler = (url, options) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-reel-1',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
                media_url: 'https://example.com/v.mp4',
              },
            ],
          });
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaDuration('media-reel-1');
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('status: 206');
      expect(text).toContain('mvhd: version=0 timescale=1000 duration=0');
      expect(text).toContain('mehd: version=0 duration=90500');
      expect(text).toContain('parse result: 90.5 sec');
      expect(text).toContain(
        'fetchMediaDurationSec_ (the collection path): 90.5 sec'
      );
    });

    it('debugMediaDuration stops without a token', () => {
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      try {
        Code.debugMediaDuration('media-reel-1');
      } finally {
        delete global.Logger;
      }
      expect(logs.join('\n')).toContain('META_ACCESS_TOKEN is not set');
    });

    it('fetches the head range first and stops when mvhd is there', () => {
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      const ranges = [];
      fetchHandler = (url, options) => {
        ranges.push(options.headers.Range);
        return binRes(206, bytes);
      };
      expect(Code.fetchMediaDurationSec_('https://example.com/v.mp4')).toBe(
        90.5
      );
      expect(ranges).toEqual(['bytes=0-524287']);
    });

    it('falls back to the tail range when the head has no mvhd', () => {
      const head = mp4WithMvhd([], 1024);
      const tail = mp4WithMvhd(mvhdBox(1, 1000, 12300), 64);
      const ranges = [];
      fetchHandler = (url, options) => {
        ranges.push(options.headers.Range);
        return binRes(206, ranges.length === 1 ? head : tail);
      };
      expect(Code.fetchMediaDurationSec_('https://example.com/v.mp4')).toBe(
        12.3
      );
      expect(ranges).toEqual(['bytes=0-524287', 'bytes=-524288']);
    });

    it('returns null on HTTP errors and fetch exceptions', () => {
      fetchHandler = () => binRes(404, []);
      expect(Code.fetchMediaDurationSec_('https://example.com/v.mp4')).toBeNull();
      fetchHandler = () => {
        throw new Error('network exploded');
      };
      expect(Code.fetchMediaDurationSec_('https://example.com/v.mp4')).toBeNull();
    });

    it('resolves stored durations first and skips non-videos', () => {
      fetchHandler = () => {
        throw new Error('must not fetch');
      };
      expect(
        Code.resolveMediaDurationSec_(
          { id: 'm1', media_type: 'VIDEO', media_product_type: 'REELS', media_url: 'https://example.com/v.mp4' },
          { m1: 33.3 }
        )
      ).toBe(33.3);
      expect(
        Code.resolveMediaDurationSec_(
          { id: 'm2', media_type: 'IMAGE', media_product_type: 'FEED', media_url: 'https://example.com/i.jpg' },
          {}
        )
      ).toBeNull();
      expect(
        Code.resolveMediaDurationSec_(
          { id: 'm3', media_type: 'VIDEO', media_product_type: 'REELS' },
          {}
        )
      ).toBeNull();
      expect(Code.resolveMediaDurationSec_(null, {})).toBeNull();
    });

    // A minimal read-only history spreadsheet holding one media
    // tab, in the shape readSnsHistoryRows_ consumes.
    const serveMediaTab = (dataRows) => {
      const rows = [Code.SNS_HISTORY_MEDIA_COLUMNS.slice(), ...dataRows];
      const sheet = {
        rows,
        getLastRow: () => rows.length,
        getRange: (row, col, numRows, numCols) => ({
          getValues: () => {
            const out = [];
            for (let i = 0; i < numRows; i++) {
              const source = rows[row - 1 + i] || [];
              out.push(source.slice(col - 1, col - 1 + numCols));
            }
            return out;
          },
          setValues: () => {},
        }),
      };
      global.SpreadsheetApp = {
        openById: vi.fn(() => ({
          getSheetByName: (name) => (name === 'media' ? sheet : null),
          insertSheet: () => sheet,
        })),
      };
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
    };

    const mediaRow = (values) => {
      const row = Code.SNS_HISTORY_MEDIA_COLUMNS.map(() => '');
      for (const [name, value] of Object.entries(values)) {
        row[Code.SNS_HISTORY_MEDIA_COLUMNS.indexOf(name)] = value;
      }
      return row;
    };

    it('reads stored durations from the media tab', () => {
      serveMediaTab([
        mediaRow({ media_id: 'm1', duration_sec: 33.3 }),
        mediaRow({ media_id: 'm2', duration_sec: '' }),
        mediaRow({ media_id: '', duration_sec: 10 }),
      ]);
      expect(Code.readStoredMediaDurations_()).toEqual({ m1: 33.3 });
    });

    it('reads no stored durations while the history is unconfigured', () => {
      delete global.SpreadsheetApp;
      expect(Code.readStoredMediaDurations_()).toEqual({});
    });

    it('measures a new reel during collection and reuses stored lengths', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'media-reel-stored', duration_sec: 33.3 }),
      ]);
      const mp4 = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      const fetched = [];
      fetchHandler = (url, options) => {
        fetched.push(url);
        if (url.includes('/media?')) {
          return res(200, {
            data: [
              Object.assign({}, reel, {
                id: 'media-reel-stored',
                media_url: 'https://example.com/stored.mp4',
              }),
              Object.assign({}, reel, {
                id: 'media-reel-new',
                media_url: 'https://example.com/new.mp4',
              }),
            ],
          });
        }
        if (url.includes('/insights')) {
          return res(200, mediaInsightsBody([['likes', 1]]));
        }
        if (url === 'https://example.com/new.mp4') {
          return binRes(206, mp4);
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_media, media_error } = Code.fetchInstagramRecentMedia_();
      expect(media_error).toBeNull();
      expect(recent_media.map((entry) => entry.duration_sec)).toEqual([
        33.3,
        90.5,
      ]);
      // The stored reel's file is never fetched again.
      expect(fetched).not.toContain('https://example.com/stored.mp4');
      expect(fetched).toContain('https://example.com/new.mp4');
    });

    it('selects only unmeasured REELS / VIDEO rows for the missing-duration diagnosis', () => {
      const rows = [
        { media_id: 'm1', type: 'REELS', duration_sec: '' },
        { media_id: 'm2', type: 'REELS', duration_sec: 104.3 },
        { media_id: 'm3', type: 'FEED', duration_sec: '' },
        { media_id: 'm4', type: 'VIDEO', duration_sec: null },
        { media_id: '', type: 'REELS', duration_sec: '' },
        { media_id: 'm5', type: 'CAROUSEL_ALBUM', duration_sec: '' },
        { media_id: 'm6', type: 'VIDEO', duration_sec: '' },
      ];
      expect(Code.selectUnmeasuredDurationMediaRows_(rows, 5)).toEqual([
        { media_id: 'm1', type: 'REELS' },
        { media_id: 'm4', type: 'VIDEO' },
        { media_id: 'm6', type: 'VIDEO' },
      ]);
      expect(Code.selectUnmeasuredDurationMediaRows_(rows, 1)).toEqual([
        { media_id: 'm1', type: 'REELS' },
      ]);
      expect(Code.selectUnmeasuredDurationMediaRows_(null, 5)).toEqual([]);
      expect(Code.selectUnmeasuredDurationMediaRows_([], 5)).toEqual([]);
    });

    it('debugMediaDurationMissing diagnoses the unmeasured videos from the media tab', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({
          media_id: 'media-reel-measured',
          type: 'REELS',
          duration_sec: 104.3,
        }),
        mediaRow({ media_id: 'media-reel-missing', type: 'REELS' }),
        mediaRow({ media_id: 'media-image-1', type: 'FEED' }),
        mediaRow({ media_id: 'media-video-missing', type: 'VIDEO' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithHeaders(mvhdBox(0, 1000, 0), mehdBox(0, 90500), 64);
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-reel-missing',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
                media_url: 'https://example.com/missing.mp4',
              },
            ],
          });
        }
        if (url.includes('/media-video-missing?fields=')) {
          return res(200, {
            id: 'media-video-missing',
            media_type: 'VIDEO',
            media_url: 'https://example.com/video.mp4',
          });
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaDurationMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain(
        'debugMediaDurationMissing: 2 unmeasured video(s)'
      );
      expect(text).toContain('media_id=media-reel-missing type=REELS');
      expect(text).toContain('media_id=media-video-missing type=VIDEO');
      expect(text).not.toContain('media-reel-measured');
      expect(text).not.toContain('media-image-1');
      expect(text).toContain('status: 206');
      expect(text).toContain('mvhd: version=0 timescale=1000 duration=0');
      expect(text).toContain('mehd: version=0 duration=90500');
      expect(text).toContain('parse result: 90.5 sec');
      expect(text).toContain(
        'fetchMediaDurationSec_ (the collection path): 90.5 sec'
      );
      // Neither the token nor any media_url reaches the log.
      expect(text).not.toContain('meta-token');
      expect(text).not.toContain('example.com');
    });

    it('debugMediaDurationMissing keeps going when one media cannot be fetched', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'media-gone', type: 'REELS' }),
        mediaRow({ media_id: 'media-reel-ok', type: 'REELS' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-reel-ok',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
                media_url: 'https://example.com/ok.mp4',
              },
            ],
          });
        }
        if (url.includes('/media-gone?fields=')) {
          return res(400, {
            error: { message: 'media gone', code: 100 },
          });
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaDurationMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('direct fetch failed: HTTP 400');
      expect(text).toContain('media_id=media-reel-ok type=REELS');
      expect(text).toContain('parse result: 90.5 sec');
    });

    it('debugMediaDurationMissing logs an exception for one media and continues', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'media-boom', type: 'REELS' }),
        mediaRow({ media_id: 'media-reel-ok', type: 'REELS' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-reel-ok',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
                media_url: 'https://example.com/ok.mp4',
              },
            ],
          });
        }
        if (url.includes('/media-boom?fields=')) {
          return {
            getResponseCode: () => 200,
            getContentText: () => {
              throw new Error('boom');
            },
          };
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaDurationMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('diagnosis failed: boom');
      expect(text).toContain('media_id=media-reel-ok type=REELS');
      expect(text).toContain('parse result: 90.5 sec');
    });

    it('debugMediaDurationMissing reports when nothing is unmeasured', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'm1', type: 'REELS', duration_sec: 10 }),
        mediaRow({ media_id: 'm2', type: 'FEED' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      try {
        Code.debugMediaDurationMissing();
      } finally {
        delete global.Logger;
      }
      expect(logs.join('\n')).toContain(
        'no REELS / VIDEO rows without a duration_sec in the media tab.'
      );
    });

    it('debugMediaDurationMissing stops while the history is unconfigured', () => {
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      try {
        Code.debugMediaDurationMissing();
      } finally {
        delete global.Logger;
      }
      expect(logs.join('\n')).toContain(
        'SNS_HISTORY_SHEET_ID is not set; nothing to diagnose.'
      );
    });

    it('summarizes a media object for the media_url diagnosis without values', () => {
      const summary = Code.summarizeMediaObjectForDebug_({
        id: 'm1',
        media_type: 'VIDEO',
        media_product_type: 'REELS',
        status: 'READY',
        permalink: 'https://www.instagram.com/reel/xyz/',
        media_url: 'https://example.com/secret.mp4',
        like_count: 12,
      });
      expect(summary.has_media_url).toBe(true);
      expect(summary.keys).toEqual([
        'id',
        'media_type',
        'media_product_type',
        'status',
        'permalink',
        'media_url',
        'like_count',
      ]);
      // Only the identifying fields keep their values; the
      // media_url and the permalink never ride along.
      expect(summary.identity).toEqual({
        media_type: 'VIDEO',
        media_product_type: 'REELS',
        status: 'READY',
      });
      expect(JSON.stringify(summary)).not.toContain('example.com');
      expect(JSON.stringify(summary)).not.toContain('instagram.com');
      expect(
        Code.summarizeMediaObjectForDebug_({ id: 'm2', media_type: 'VIDEO' })
          .has_media_url
      ).toBe(false);
      expect(Code.summarizeMediaObjectForDebug_(null)).toBeNull();
      expect(Code.summarizeMediaObjectForDebug_('m3')).toBeNull();
    });

    it('debugMediaUrlMissing compares the list object and both direct fetches', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({
          media_id: 'media-measured',
          type: 'REELS',
          duration_sec: 104.3,
        }),
        mediaRow({ media_id: 'media-a', type: 'REELS' }),
        mediaRow({ media_id: 'media-image-1', type: 'FEED' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-a',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
                permalink: 'https://www.instagram.com/reel/xyz/',
              },
            ],
          });
        }
        if (url.includes('/media-a?access_token=')) {
          return res(200, {
            id: 'media-a',
            media_type: 'VIDEO',
            media_product_type: 'REELS',
            timestamp: '2026-11-15T00:00:00+0000',
            media_url: 'https://example.com/a.mp4',
          });
        }
        if (url.includes('/media-a?fields=media_url')) {
          return res(200, {
            id: 'media-a',
            media_type: 'VIDEO',
            media_product_type: 'REELS',
            media_url: 'https://example.com/a.mp4',
          });
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaUrlMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('debugMediaUrlMissing: 1 unmeasured video(s)');
      expect(text).toContain('media_id=media-a type=REELS');
      expect(text).not.toContain('media-measured');
      expect(text).not.toContain('media-image-1');
      expect(text).toContain('recent list object: media_url ABSENT');
      expect(text).toContain(
        'keys: id, media_type, media_product_type, permalink'
      );
      expect(text).toContain('media_type=VIDEO media_product_type=REELS');
      expect(text).toContain('direct fetch (no fields): media_url present');
      expect(text).toContain(
        'direct fetch (fields=media_url,media_type,media_product_type): ' +
          'media_url present'
      );
      expect(text).toContain(
        'fetchMediaDurationSec_ (via a direct fetch): 90.5 sec'
      );
      // Neither the token, a media_url nor a permalink reaches the log.
      expect(text).not.toContain('meta-token');
      expect(text).not.toContain('example.com');
      expect(text).not.toContain('instagram.com/reel');
    });

    it('debugMediaUrlMissing reports when no request shape returns a media_url', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'media-x', type: 'REELS' }),
        mediaRow({ media_id: 'media-y', type: 'VIDEO' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, {
            data: [
              {
                id: 'media-x',
                media_type: 'VIDEO',
                media_product_type: 'REELS',
              },
            ],
          });
        }
        if (url.includes('/media-x?access_token=')) {
          return res(400, { error: { message: 'media gone', code: 100 } });
        }
        if (url.includes('/media-x?fields=media_url')) {
          return res(200, {
            id: 'media-x',
            media_type: 'VIDEO',
            media_product_type: 'REELS',
          });
        }
        if (url.includes('/media-y?')) {
          return res(200, { id: 'media-y', media_type: 'VIDEO' });
        }
        throw new Error('unexpected url: ' + url);
      };
      try {
        Code.debugMediaUrlMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('debugMediaUrlMissing: 2 unmeasured video(s)');
      expect(text).toContain('recent list object: media_url ABSENT');
      expect(text).toContain('direct fetch (no fields): failed: HTTP 400');
      expect(text).toContain(
        'no media_url from either direct fetch; the duration was not probed.'
      );
      // The second post is still diagnosed, as not in the list.
      expect(text).toContain('media_id=media-y type=VIDEO');
      expect(text).toContain(
        'recent list object: (not in the recent media list)'
      );
      expect(text).not.toContain('meta-token');
    });

    it('debugMediaUrlMissing logs an exception for one media and continues', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'media-boom', type: 'REELS' }),
        mediaRow({ media_id: 'media-ok', type: 'REELS' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      const bytes = mp4WithMvhd(mvhdBox(0, 1000, 90500), 64);
      fetchHandler = (url) => {
        if (url.includes('/media?fields=')) {
          return res(200, { data: [] });
        }
        if (url.includes('/media-boom?')) {
          return {
            getResponseCode: () => 200,
            getContentText: () => {
              throw new Error('boom');
            },
          };
        }
        if (url.includes('/media-ok?')) {
          return res(200, {
            id: 'media-ok',
            media_type: 'VIDEO',
            media_product_type: 'REELS',
            media_url: 'https://example.com/ok.mp4',
          });
        }
        return binRes(206, bytes);
      };
      try {
        Code.debugMediaUrlMissing();
      } finally {
        delete global.Logger;
      }
      const text = logs.join('\n');
      expect(text).toContain('diagnosis failed: boom');
      expect(text).toContain('media_id=media-ok type=REELS');
      expect(text).toContain(
        'fetchMediaDurationSec_ (via a direct fetch): 90.5 sec'
      );
      expect(text).not.toContain('example.com');
    });

    it('debugMediaUrlMissing reports when nothing is unmeasured', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      serveMediaTab([
        mediaRow({ media_id: 'm1', type: 'REELS', duration_sec: 10 }),
        mediaRow({ media_id: 'm2', type: 'FEED' }),
      ]);
      const logs = [];
      global.Logger = { log: vi.fn((line) => logs.push(String(line))) };
      try {
        Code.debugMediaUrlMissing();
      } finally {
        delete global.Logger;
      }
      expect(logs.join('\n')).toContain(
        'no REELS / VIDEO rows without a duration_sec in the media tab.'
      );
    });
  });

  describe('YouTube detail', () => {
    it('collects channel totals and the newest videos', () => {
      mockYouTubeFull();
      const detail = Code.fetchYouTubeChannelDetail_();
      expect(detail).toEqual({
        subscribers: 8,
        total_views: 123456,
        video_count: 42,
        recent_videos: [
          {
            id: 'vid1',
            title: '川口の歌',
            published_at: '2026-11-08T00:00:00Z',
            views: 1000,
            likes: 50,
            comments: 4,
            duration_sec: 205,
            url: 'https://www.youtube.com/watch?v=vid1',
          },
        ],
        youtube_error: null,
      });
      expect(global.YouTube.PlaylistItems.list).toHaveBeenCalledWith('snippet', {
        playlistId: 'UUuploads',
        maxResults: 10,
      });
      expect(global.YouTube.Videos.list).toHaveBeenCalledWith(
        'statistics,contentDetails',
        { id: 'vid1' }
      );
    });

    it('records the error and keeps nulls when the API throws', () => {
      global.YouTube = {
        Channels: {
          list: vi.fn(() => {
            throw new Error('quota exceeded');
          }),
        },
        PlaylistItems: { list: vi.fn(() => ({ items: [] })) },
        Videos: { list: vi.fn(() => ({ items: [] })) },
      };
      const detail = Code.fetchYouTubeChannelDetail_();
      expect(detail.subscribers).toBeNull();
      expect(detail.total_views).toBeNull();
      expect(detail.video_count).toBeNull();
      expect(detail.recent_videos).toBeNull();
      expect(detail.youtube_error).toContain('quota exceeded');
    });

    it('keeps the videos when only the statistics call fails', () => {
      mockYouTubeFull();
      const full = global.YouTube.Channels.list.getMockImplementation();
      global.YouTube.Channels.list = vi.fn((part) => {
        if (part === 'statistics') {
          throw new Error('statistics down');
        }
        return full(part);
      });
      const detail = Code.fetchYouTubeChannelDetail_();
      expect(detail.subscribers).toBeNull();
      expect(detail.total_views).toBeNull();
      expect(detail.recent_videos).toHaveLength(1);
      expect(detail.youtube_error).toContain('statistics down');
      expect(detail.youtube_error).not.toContain('recent videos');
    });

    it('reports the unavailable service and keeps subscribers null', () => {
      const detail = Code.fetchYouTubeChannelDetail_();
      expect(detail.subscribers).toBeNull();
      expect(detail.recent_videos).toBeNull();
      expect(detail.youtube_error).toBe('YouTube advanced service is unavailable');
    });
  });

  describe('Threads detail', () => {
    const THREADS_POSTS = [
      {
        id: 'th-post-1',
        text: '川口の投稿その1',
        timestamp: '2026-11-09T01:00:00+0000',
        permalink: 'https://www.threads.net/@freddiefujiwara/post/AAA',
        media_type: 'TEXT_POST',
      },
      {
        id: 'th-post-2',
        text: '写真つきの投稿',
        timestamp: '2026-11-08T01:00:00+0000',
        permalink: 'https://www.threads.net/@freddiefujiwara/post/BBB',
        media_type: 'IMAGE',
      },
    ];

    const threadsDailyBody = (name, values) => ({
      data: [
        {
          name,
          period: 'day',
          values: values.map((value) => ({ value })),
        },
      ],
    });

    // Routes every Threads URL collectSnsCounts (or the detail
    // fetchers) can produce. Account metrics are per-metric
    // requests: views comes back as a daily series to sum, the
    // interaction metrics as total_value bodies.
    const mockThreadsSuccess = () => {
      const accountTotals = { likes: 40, replies: 12, reposts: 5, quotes: 3 };
      fetchHandler = (url) => {
        if (url.includes('/threads_insights')) {
          const metric = metricFromUrl(url);
          if (metric === 'followers_count') {
            return res(200, totalValueBody('followers_count', 252));
          }
          if (metric === 'views') {
            return res(200, threadsDailyBody('views', [100, 250]));
          }
          if (metric in accountTotals) {
            return res(200, totalValueBody(metric, accountTotals[metric]));
          }
          throw new Error('unexpected threads metric: ' + metric);
        }
        if (url.includes('/threads?')) {
          return res(200, { data: THREADS_POSTS });
        }
        if (url.includes('th-post-1/insights')) {
          return res(
            200,
            mediaInsightsBody([
              ['views', 500],
              ['likes', 20],
              ['replies', 4],
              ['reposts', 2],
              ['quotes', 1],
            ])
          );
        }
        if (url.includes('th-post-2/insights')) {
          return res(
            200,
            mediaInsightsBody([
              ['views', 80],
              ['likes', 3],
            ])
          );
        }
        throw new Error('unexpected url: ' + url);
      };
    };

    it('collects account totals, summing the daily views series', () => {
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      mockThreadsSuccess();
      const detail = Code.fetchThreadsAccountDetail_();
      expect(detail).toEqual({
        views_30d: 350,
        interactions_30d: { total: 60, likes: 40, replies: 12, reposts: 5, quotes: 3 },
        detail_error: null,
      });
    });

    it('returns nulls without a token and never fetches', () => {
      const detail = Code.fetchThreadsAccountDetail_();
      expect(detail.views_30d).toBeNull();
      expect(detail.interactions_30d).toEqual({
        total: null,
        likes: null,
        replies: null,
        reposts: null,
        quotes: null,
      });
      expect(detail.detail_error).toBeNull();
      const posts = Code.fetchThreadsRecentPosts_();
      expect(posts).toEqual({ recent_posts: null, posts_error: null });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('nulls only the rejected metric and records it in detail_error', () => {
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      mockThreadsSuccess();
      const inner = fetchHandler;
      fetchHandler = (url) => {
        if (url.includes('/threads_insights') && url.includes('metric=replies')) {
          return res(400, {
            error: { message: 'Invalid metric', code: 100 },
          });
        }
        return inner(url);
      };
      const detail = Code.fetchThreadsAccountDetail_();
      expect(detail.views_30d).toBe(350);
      expect(detail.interactions_30d.likes).toBe(40);
      expect(detail.interactions_30d.replies).toBeNull();
      expect(detail.interactions_30d.total).toBe(48);
      expect(detail.detail_error).toContain('replies');
      expect(detail.detail_error).toContain('Invalid metric');
      expect(detail.detail_error).not.toContain('threads-token');
    });

    it('collects recent posts with their insights merged in', () => {
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      mockThreadsSuccess();
      const { recent_posts, posts_error } = Code.fetchThreadsRecentPosts_();
      expect(posts_error).toBeNull();
      expect(recent_posts).toEqual([
        {
          id: 'th-post-1',
          type: 'TEXT_POST',
          posted_at: '2026-11-09T01:00:00+0000',
          text: '川口の投稿その1',
          permalink: 'https://www.threads.net/@freddiefujiwara/post/AAA',
          views: 500,
          likes: 20,
          replies: 4,
          reposts: 2,
          quotes: 1,
        },
        {
          id: 'th-post-2',
          type: 'IMAGE',
          posted_at: '2026-11-08T01:00:00+0000',
          text: '写真つきの投稿',
          permalink: 'https://www.threads.net/@freddiefujiwara/post/BBB',
          views: 80,
          likes: 3,
          replies: null,
          reposts: null,
          quotes: null,
        },
      ]);
    });

    it('nulls the whole section when the threads list fails', () => {
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      fetchHandler = (url) => {
        if (url.includes('/threads?')) {
          return res(403, {
            error: {
              message: 'Application does not have permission for this action',
              code: 10,
            },
          });
        }
        throw new Error('unexpected url: ' + url);
      };
      const { recent_posts, posts_error } = Code.fetchThreadsRecentPosts_();
      expect(recent_posts).toBeNull();
      expect(posts_error).toContain('threads list');
      expect(posts_error).toContain('code=10');
    });

    it('keeps a post with nulls when only its insights fail', () => {
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      mockThreadsSuccess();
      const inner = fetchHandler;
      fetchHandler = (url) => {
        if (url.includes('th-post-2/insights')) {
          return res(400, { error: { message: 'No insights for reposts', code: 100 } });
        }
        return inner(url);
      };
      const { recent_posts, posts_error } = Code.fetchThreadsRecentPosts_();
      expect(recent_posts).toHaveLength(2);
      expect(recent_posts[0].views).toBe(500);
      expect(recent_posts[1]).toMatchObject({
        id: 'th-post-2',
        views: null,
        likes: null,
        replies: null,
        reposts: null,
        quotes: null,
      });
      expect(posts_error).toContain('1 of 2 post insights failed');
      expect(posts_error).toContain('th-post-2');
    });

    it('parseThreadsMediaInsights_ maps known metrics and ignores the rest', () => {
      const parsed = Code.parseThreadsMediaInsights_({
        data: [
          { name: 'views', values: [{ value: 42 }] },
          { name: 'likes', total_value: { value: 7 } },
          { name: 'shares', values: [{ value: 9 }] },
          { name: 'replies', values: [{ value: 'many' }] },
          { values: [{ value: 1 }] },
        ],
      });
      expect(parsed).toEqual({ views: 42, likes: 7 });
      expect(Code.parseThreadsMediaInsights_(null)).toEqual({});
      expect(Code.parseThreadsMediaInsights_({ data: 'nope' })).toEqual({});
    });

    it('parseThreadsInsightsByName_ reads totals per metric name', () => {
      const totals = Code.parseThreadsInsightsByName_({
        data: [
          { name: 'views', values: [{ value: 10 }, { value: 5 }] },
          { name: 'likes', total_value: { value: 33 } },
          { name: 'quotes', values: [] },
        ],
      });
      expect(totals).toEqual({ views: 15, likes: 33 });
      expect(Code.parseThreadsInsightsByName_(null)).toEqual({});
    });

    it('buildThreadsPostEntry_ defaults missing fields and caps the text', () => {
      expect(Code.buildThreadsPostEntry_(null)).toEqual({
        id: null,
        type: null,
        posted_at: null,
        text: '',
        permalink: null,
        views: null,
        likes: null,
        replies: null,
        reposts: null,
        quotes: null,
      });
      const long = Code.buildThreadsPostEntry_({
        id: 123,
        text: 'あ'.repeat(3000),
      });
      expect(long.id).toBe('123');
      expect(long.text).toHaveLength(2000);
    });

    it('stores the Threads detail in the snapshot via collectSnsCounts', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      store.META_THREADS_ACCESS_TOKEN = 'threads-token';
      mockThreadsSuccess();
      const threadsHandler = fetchHandler;
      fetchHandler = (url) => {
        if (url.includes('graph.threads.net')) {
          return threadsHandler(url);
        }
        if (url.includes('graph.facebook.com')) {
          return res(200, { followers_count: 100, media_count: 10 });
        }
        throw new Error('unexpected url: ' + url);
      };
      mockYouTube({ items: [] });
      const snapshot = Code.collectSnsCounts();
      expect(snapshot.threads.followers).toBe(252);
      expect(snapshot.threads.views_30d).toBe(350);
      expect(snapshot.threads.interactions_30d).toEqual({
        total: 60,
        likes: 40,
        replies: 12,
        reposts: 5,
        quotes: 3,
      });
      expect(snapshot.threads.detail_error).toBeNull();
      expect(snapshot.threads.recent_posts).toHaveLength(2);
      expect(snapshot.threads.recent_posts[0].views).toBe(500);
      expect(snapshot.threads.posts_error).toBeNull();
      // The public projection still exposes followers only.
      const detail = Code.buildSnsDetailResponse_();
      expect(detail.threads.recent_posts).toHaveLength(2);
      expect(Code.buildSnsCountsResponse_().threads).toEqual({
        followers: 252,
      });
    });
  });

  describe('setupSnsTriggers', () => {
    it('replaces existing collectSnsCounts triggers with one hourly trigger', () => {
      const mine = { getHandlerFunction: () => 'collectSnsCounts' };
      const other = { getHandlerFunction: () => 'somethingElse' };
      triggers = [mine, other];
      Code.setupSnsTriggers();
      expect(global.ScriptApp.deleteTrigger).toHaveBeenCalledTimes(1);
      expect(global.ScriptApp.deleteTrigger).toHaveBeenCalledWith(mine);
      expect(createdTriggers).toEqual([{ handler: 'collectSnsCounts', hours: 1 }]);
    });
  });

  describe('collectReactionsFast', () => {
    const mockFastFetch = (urls) => {
      fetchHandler = (url) => {
        urls.push(url);
        if (url.includes('/media?')) {
          return res(200, { data: MEDIA_LIST });
        }
        if (url.includes('/insights') && url.includes('media-')) {
          return res(
            200,
            mediaInsightsBody([
              ['views', 100],
              ['reach', 90],
              ['likes', 10],
              ['comments', 2],
              ['shares', 1],
              ['saved', 3],
              ['total_interactions', 16],
            ])
          );
        }
        if (url.includes('graph.threads.net') && url.includes('/threads?')) {
          return res(200, {
            data: [
              {
                id: 'th-post-1',
                text: 'テスト投稿',
                timestamp: '2026-11-08T00:00:00+0000',
                permalink: 'https://www.threads.net/@example/post/ABC',
                media_type: 'TEXT_POST',
              },
            ],
          });
        }
        if (url.includes('th-post-1/insights')) {
          return res(200, {
            data: [
              { name: 'views', values: [{ value: 500 }] },
              { name: 'likes', values: [{ value: 40 }] },
              { name: 'replies', values: [{ value: 3 }] },
              { name: 'reposts', values: [{ value: 2 }] },
              { name: 'quotes', values: [{ value: 1 }] },
            ],
          });
        }
        throw new Error('unexpected url: ' + url);
      };
    };

    it('fetches only recent media/post counts and leaves the stored snapshot untouched', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      const stored = JSON.stringify({ collected_at: 'hourly', instagram: { freddiefujiwara: 1988 } });
      store.SNS_COUNTS_SNAPSHOT = stored;
      const urls = [];
      mockFastFetch(urls);

      const snapshot = Code.collectReactionsFast();

      expect(Object.keys(snapshot).sort()).toEqual(['collected_at', 'instagram', 'threads']);
      expect(snapshot.instagram.recent_media.map((m) => m.id)).toEqual([
        'media-reel-1',
        'media-image-1',
      ]);
      expect(snapshot.instagram.recent_media[0].likes).toBe(10);
      expect(snapshot.instagram.recent_media[0].comments).toBe(2);
      expect(snapshot.threads.recent_posts).toHaveLength(1);
      expect(snapshot.threads.recent_posts[0]).toMatchObject({
        id: 'th-post-1',
        views: 500,
        likes: 40,
        replies: 3,
      });
      // The hourly run stays the only writer of the snapshot/history:
      // the fast run must not overwrite the stored snapshot.
      expect(store.SNS_COUNTS_SNAPSHOT).toBe(stored);
      // No follower / account-insights / demographics fetches: those
      // belong to the hourly collection only.
      const joined = urls.join('\n');
      expect(joined).not.toContain('followers_count');
      expect(joined).not.toContain('media_count');
      expect(joined).not.toContain('follower_demographics');
      expect(joined).not.toContain('threads_insights');
      expect(global.YouTube).toBeUndefined();
    });

    it('returns null sections without a token and still does not store a snapshot', () => {
      const snapshot = Code.collectReactionsFast();
      expect(snapshot.instagram.recent_media).toBeNull();
      expect(snapshot.threads.recent_posts).toBeNull();
      expect(store.SNS_COUNTS_SNAPSHOT).toBeUndefined();
    });

    it('survives fetch failures with null sections', () => {
      store.META_ACCESS_TOKEN = 'meta-token';
      fetchHandler = () => {
        throw new Error('network down');
      };
      const snapshot = Code.collectReactionsFast();
      expect(snapshot.instagram.recent_media).toBeNull();
      expect(snapshot.threads.recent_posts).toBeNull();
      expect(store.SNS_COUNTS_SNAPSHOT).toBeUndefined();
    });
  });

  describe('setupReactionsFastTrigger', () => {
    it('replaces existing collectReactionsFast triggers with one 30-minute trigger', () => {
      const mine = { getHandlerFunction: () => 'collectReactionsFast' };
      const hourly = { getHandlerFunction: () => 'collectSnsCounts' };
      triggers = [mine, hourly];
      Code.setupReactionsFastTrigger();
      expect(global.ScriptApp.deleteTrigger).toHaveBeenCalledTimes(1);
      expect(global.ScriptApp.deleteTrigger).toHaveBeenCalledWith(mine);
      expect(createdTriggers).toEqual([{ handler: 'collectReactionsFast', minutes: 30 }]);
    });
  });
});
