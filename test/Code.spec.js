import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as Code from '../src/Code.js';

const PROPERTY_ID = '123456789';

describe('Code.js', () => {
  let outputs;
  let store;
  let uuidCounter;

  beforeEach(() => {
    vi.clearAllMocks();
    outputs = [];
    store = {};
    uuidCounter = 0;
    delete global.UrlFetchApp;
    delete global.ContentService;
    delete global.PropertiesService;
    delete global.ScriptApp;
    delete global.Utilities;

    global.Utilities = {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: vi.fn((algo, value) => [
        ...createHash('sha256').update(String(value)).digest(),
      ]),
      getUuid: vi.fn(() => '00000000-0000-4000-8000-00000000000' + uuidCounter++),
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
      MimeType: { JSON: 'application/json' },
    };
    global.ScriptApp = { getOAuthToken: vi.fn(() => 'test-token') };
  });

  const setProperty = (value) => {
    if (value == null) {
      delete store.GA4_PROPERTY_ID;
    } else {
      store.GA4_PROPERTY_ID = value;
    }
  };

  const mockFetch = (status, body) => {
    global.UrlFetchApp = {
      fetch: vi.fn(() => ({
        getResponseCode: () => status,
        getContentText: () => JSON.stringify(body),
      })),
    };
  };

  const lastJson = () => JSON.parse(outputs[outputs.length - 1].text);

  // The private actions sit behind the auth gate even when no auth
  // properties are configured, so data-serving tests present a
  // freshly issued share token.
  const testShareToken = () => Code.issueShareSession_().share_token;

  // A readable stand-in for one history-sheet tab: rows are the
  // raw cell values, header row first.
  const makeSheet = (rows) => {
    const sheet = {
      rows,
      getLastRow: () => sheet.rows.length,
      getRange: (row, col, numRows, numCols) => ({
        getValues: () => {
          const out = [];
          for (let i = 0; i < numRows; i++) {
            const source = sheet.rows[row - 1 + i] || [];
            out.push(source.slice(col - 1, col - 1 + numCols));
          }
          return out;
        },
      }),
    };
    return sheet;
  };

  // Points SNS_HISTORY_SHEET_ID at a fake spreadsheet whose
  // tabs hold the given rows (header included).
  const mockHistorySheet = (tabs) => {
    const sheets = {};
    for (const [name, rows] of Object.entries(tabs)) {
      sheets[name] = makeSheet(rows);
    }
    global.SpreadsheetApp = {
      openById: vi.fn(() => ({
        getSheetByName: (name) => sheets[name] || null,
      })),
    };
    store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
  };

  const BLOG_TOTALS_TAB = [
    Code.SNS_HISTORY_BLOG_TOTALS_COLUMNS,
    ['28d', 4925, 241, 900, '2026-11-09T06:00:00.000Z'],
  ];
  const BLOG_PAGES_TAB = [
    Code.SNS_HISTORY_BLOG_PAGES_COLUMNS,
    ['/blog/1abcdefghijklmnopqrstuvwx', '記事タイトル', 321, '2026-11-09T06:00:00.000Z'],
    ['/', 'トップ', 123, '2026-11-09T06:00:00.000Z'],
  ];

  describe('doGet', () => {
    it('returns an error when GA4_PROPERTY_ID is not set', () => {
      setProperty(null);
      Code.doGet({ parameter: {} });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.error).toContain('GA4_PROPERTY_ID');
    });

    it('returns the page ranking from the history sheet with default parameters', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({ parameter: { share_token: testShareToken() } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.property).toBe(PROPERTY_ID);
      expect(json.startDate).toBe('28daysAgo');
      expect(json.endDate).toBe('today');
      expect(json.metrics).toEqual(['screenPageViews', 'activeUsers', 'sessions']);
      expect(json.dimensions).toEqual(['pagePath']);
      expect(json.data.rowCount).toBe(2);
      expect(json.data.rows[0]).toEqual({
        dimensionValues: [{ value: '/blog/1abcdefghijklmnopqrstuvwx' }],
        metricValues: [{ value: '321' }, { value: '0' }, { value: '0' }],
      });
      // The GA4 Data API is not called to render the screen.
      expect(global.UrlFetchApp).toBeUndefined();
    });

    it('serves the totals shape from blog_totals (the share-validation call)', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_totals: BLOG_TOTALS_TAB });
      Code.doGet({
        parameter: { dimensions: '', limit: '1', share_token: testShareToken() },
      });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.dimensions).toEqual([]);
      expect(json.data.rows).toEqual([
        {
          dimensionValues: [],
          metricValues: [{ value: '4925' }, { value: '241' }, { value: '900' }],
        },
      ]);
    });

    it('rejects report shapes the sheet cannot answer', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB, blog_totals: BLOG_TOTALS_TAB });
      const shareToken = testShareToken();
      Code.doGet({ parameter: { dimensions: 'sessionMedium', share_token: shareToken } });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().error).toContain('unsupported report parameters');
      Code.doGet({
        parameter: { dimensions: '', metrics: 'sessions,activeUsers', share_token: shareToken },
      });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().error).toContain('unsupported report parameters');
      Code.doGet({
        parameter: {
          dimensions: 'date',
          metrics: 'screenPageViews,activeUsers',
          share_token: shareToken,
        },
      });
      expect(lastJson().ok).toBe(false);
    });

    it('falls back to the default limit for an invalid limit', () => {
      setProperty(PROPERTY_ID);
      const rows = [Code.SNS_HISTORY_BLOG_PAGES_COLUMNS];
      for (let i = 0; i < 30; i++) {
        rows.push(['/p' + i, '', 100 - i, '2026-11-09T06:00:00.000Z']);
      }
      mockHistorySheet({ blog_pages: rows });
      Code.doGet({ parameter: { limit: 'abc', share_token: testShareToken() } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.data.rows).toHaveLength(25);
      expect(json.data.rowCount).toBe(30);
    });

    it('applies offset and limit to the sheet rows', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({
        parameter: { offset: '1', limit: '1', share_token: testShareToken() },
      });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.offset).toBe(1);
      expect(json.data.rows).toEqual([
        {
          dimensionValues: [{ value: '/' }],
          metricValues: [{ value: '123' }, { value: '0' }, { value: '0' }],
        },
      ]);
      expect(json.data.rowCount).toBe(2);
    });

    it('answers an error when the sheet holds no blog data yet', () => {
      setProperty(PROPERTY_ID);
      Code.doGet({ parameter: { share_token: testShareToken() } });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.error).toContain('has not been collected');
    });

    it('answers an error (never a live GA4 call) when the sheet read fails', () => {
      setProperty(PROPERTY_ID);
      mockFetch(200, { rows: [] });
      store.SNS_HISTORY_SHEET_ID = 'history-sheet-id';
      global.SpreadsheetApp = {
        openById: vi.fn(() => {
          throw new Error('drive exploded');
        }),
      };
      Code.doGet({ parameter: { share_token: testShareToken() } });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('works when called without an event object', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet();
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.status).toBe(401);
    });
  });

  describe('parseListParam_', () => {
    it('splits, trims and drops empty entries', () => {
      expect(Code.parseListParam_(' a, b ,,c ', 'x')).toEqual(['a', 'b', 'c']);
    });

    it('uses the fallback when the value is missing', () => {
      expect(Code.parseListParam_(null, 'pagePath')).toEqual(['pagePath']);
      expect(Code.parseListParam_(undefined, 'pagePath')).toEqual(['pagePath']);
    });
  });

  describe('parseRunParams_', () => {
    it('applies defaults for an empty parameter set', () => {
      const params = Code.parseRunParams_({});
      expect(params).toEqual({
        startDate: '28daysAgo',
        endDate: 'today',
        metrics: ['screenPageViews', 'activeUsers', 'sessions'],
        dimensions: ['pagePath'],
        limit: 25,
        offset: 0,
        filters: [],
      });
    });

    it('floors a fractional limit', () => {
      expect(Code.parseRunParams_({ limit: '7.9' }).limit).toBe(7);
    });

    it('rejects zero and negative limits', () => {
      expect(Code.parseRunParams_({ limit: '0' }).limit).toBe(25);
      expect(Code.parseRunParams_({ limit: '-3' }).limit).toBe(25);
    });

    it('parses a valid offset and rejects invalid ones', () => {
      expect(Code.parseRunParams_({ offset: '25' }).offset).toBe(25);
      expect(Code.parseRunParams_({ offset: '2.9' }).offset).toBe(2);
      expect(Code.parseRunParams_({ offset: '-5' }).offset).toBe(0);
      expect(Code.parseRunParams_({ offset: 'abc' }).offset).toBe(0);
    });
  });

  describe('parseFilterClauses_', () => {
    it('returns an empty list for missing or empty input', () => {
      expect(Code.parseFilterClauses_(null)).toEqual([]);
      expect(Code.parseFilterClauses_('')).toEqual([]);
    });

    it('parses a single clause', () => {
      expect(Code.parseFilterClauses_('pagePath:contains:/blog/')).toEqual([
        { fieldName: 'pagePath', matchType: 'CONTAINS', value: '/blog/' },
      ]);
    });

    it('parses multiple clauses and keeps colons inside the value', () => {
      const clauses = Code.parseFilterClauses_(
        'pagePath:beginsWith:/blog/;sessionDefaultChannelGroup:exact:Organic Search'
      );
      expect(clauses).toEqual([
        { fieldName: 'pagePath', matchType: 'BEGINS_WITH', value: '/blog/' },
        {
          fieldName: 'sessionDefaultChannelGroup',
          matchType: 'EXACT',
          value: 'Organic Search',
        },
      ]);
    });

    it('supports endsWith and regexp', () => {
      expect(Code.parseFilterClauses_('pagePath:endsWith:.html')[0].matchType).toBe(
        'ENDS_WITH'
      );
      expect(Code.parseFilterClauses_('pagePath:regexp:^/a:b$')[0]).toEqual({
        fieldName: 'pagePath',
        matchType: 'FULL_REGEXP',
        value: '^/a:b$',
      });
    });

    it('throws for malformed clauses', () => {
      expect(() => Code.parseFilterClauses_('pagePath')).toThrow('Invalid filter clause');
      expect(() => Code.parseFilterClauses_('pagePath:typo:x')).toThrow(
        'Invalid filter clause'
      );
      expect(() => Code.parseFilterClauses_('pagePath:exact:')).toThrow(
        'Invalid filter clause'
      );
      expect(() => Code.parseFilterClauses_(':exact:x')).toThrow('Invalid filter clause');
    });
  });

  describe('buildDimensionFilter_', () => {
    it('returns a plain filter for one clause', () => {
      const filter = Code.buildDimensionFilter_([
        { fieldName: 'pagePath', matchType: 'EXACT', value: '/' },
      ]);
      expect(filter).toEqual({
        filter: {
          fieldName: 'pagePath',
          stringFilter: { matchType: 'EXACT', value: '/', caseSensitive: false },
        },
      });
    });

    it('wraps multiple clauses in an AND group', () => {
      const filter = Code.buildDimensionFilter_([
        { fieldName: 'pagePath', matchType: 'CONTAINS', value: '/blog/' },
        { fieldName: 'deviceCategory', matchType: 'EXACT', value: 'mobile' },
      ]);
      expect(filter.andGroup.expressions).toHaveLength(2);
      expect(filter.andGroup.expressions[1].filter.fieldName).toBe('deviceCategory');
    });
  });

  describe('buildReportRequest_', () => {
    it('builds metrics and dimensions as name objects', () => {
      const body = Code.buildReportRequest_({
        startDate: '2026-11-01',
        endDate: '2026-11-05',
        metrics: ['sessions'],
        dimensions: ['date'],
        limit: 10,
      });
      expect(body.metrics).toEqual([{ name: 'sessions' }]);
      expect(body.dimensions).toEqual([{ name: 'date' }]);
      expect(body.orderBys).toEqual([{ metric: { metricName: 'sessions' }, desc: true }]);
    });

    it('omits orderBys when there are no metrics', () => {
      const body = Code.buildReportRequest_({
        startDate: '28daysAgo',
        endDate: 'today',
        metrics: [],
        dimensions: ['date'],
        limit: 10,
      });
      expect(body.orderBys).toBeUndefined();
    });

    it('includes offset and dimensionFilter when provided', () => {
      const body = Code.buildReportRequest_({
        startDate: '28daysAgo',
        endDate: 'today',
        metrics: ['sessions'],
        dimensions: ['pagePath'],
        limit: 10,
        offset: 30,
        filters: [{ fieldName: 'pagePath', matchType: 'CONTAINS', value: '/blog/' }],
      });
      expect(body.offset).toBe('30');
      expect(body.dimensionFilter.filter.fieldName).toBe('pagePath');
    });

    it('defaults the offset to 0 and omits dimensionFilter without filters', () => {
      const body = Code.buildReportRequest_({
        startDate: '28daysAgo',
        endDate: 'today',
        metrics: ['sessions'],
        dimensions: ['pagePath'],
        limit: 10,
      });
      expect(body.offset).toBe('0');
      expect(body.dimensionFilter).toBeUndefined();
    });
  });

  describe('doGet with filter and offset', () => {
    it('rejects filtered reports: the sheet serves fixed shapes only', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({
        parameter: {
          filter: 'pagePath:contains:/list-of-stuff/',
          offset: '50',
          limit: '10',
          share_token: testShareToken(),
        },
      });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.error).toContain('unsupported report parameters');
    });

    it('returns an error JSON for an invalid filter clause', () => {
      setProperty(PROPERTY_ID);
      mockFetch(200, { rows: [] });
      Code.doGet({
        parameter: { filter: 'pagePath', share_token: testShareToken() },
      });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.error).toContain('Invalid filter clause');
    });
  });

  describe('share sessions', () => {
    it('validates an issued token and rejects others', () => {
      store.SHARE_TOKEN_HASH = Code.hashShareToken_('tok123');
      store.SHARE_EXPIRES_AT = '2999-01-01T00:00:00.000Z';
      expect(Code.validateShareToken_('tok123')).toEqual({
        expires_at: '2999-01-01T00:00:00.000Z',
      });
      expect(Code.validateShareToken_('wrong')).toBeNull();
      expect(Code.validateShareToken_(undefined)).toBeNull();
      expect(Code.validateShareToken_('')).toBeNull();
    });

    it('rejects expired or unissued tokens', () => {
      expect(Code.validateShareToken_('tok123')).toBeNull();
      store.SHARE_TOKEN_HASH = Code.hashShareToken_('tok123');
      store.SHARE_EXPIRES_AT = '2000-01-01T00:00:00.000Z';
      expect(Code.validateShareToken_('tok123')).toBeNull();
      delete store.SHARE_EXPIRES_AT;
      expect(Code.validateShareToken_('tok123')).toBeNull();
    });

    it('issueShareSession_ stores only the hash and returns the token', () => {
      const session = Code.issueShareSession_();
      expect(session.share_token).toMatch(/^[0-9a-f]{64}$/);
      expect(session.ttl_seconds).toBe(30 * 24 * 60 * 60);
      expect(store.SHARE_TOKEN_HASH).toBe(Code.hashShareToken_(session.share_token));
      expect(store.SHARE_TOKEN_HASH).not.toBe(session.share_token);
      expect(Code.validateShareToken_(session.share_token)).not.toBeNull();
    });

    it('issuing a new token invalidates the previous one', () => {
      const first = Code.issueShareSession_().share_token;
      const second = Code.issueShareSession_().share_token;
      expect(first).not.toBe(second);
      expect(Code.validateShareToken_(first)).toBeNull();
      expect(Code.validateShareToken_(second)).not.toBeNull();
    });

    it('revokeShareSession_ clears the stored token', () => {
      const token = Code.issueShareSession_().share_token;
      expect(Code.revokeShareSession_()).toEqual({ revoked: true });
      expect(store.SHARE_TOKEN_HASH).toBeUndefined();
      expect(Code.validateShareToken_(token)).toBeNull();
    });

    it('issueShareToken logs a #share= frontend URL', () => {
      const url = Code.issueShareToken();
      expect(url).toMatch(/^https:\/\/freddiefujiwara\.com\/social\/#share=[0-9a-f]{64}$/);
    });

    it('hashShareToken_ produces a SHA-256 hex digest', () => {
      expect(Code.hashShareToken_('abc')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      );
    });
  });

  describe('google id token auth', () => {
    const CLIENT_ID = 'test-client-id';
    const EMAIL = 'owner@example.com';

    // Local JWT verification: mint real RS256 tokens with a
    // disposable key and seed its public half as GOOGLE_JWKS_JSON.
    // A known kid must verify with no UrlFetch at all, so the
    // fetch mock throws. All fixture values are dummy data.
    const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const TEST_JWKS = JSON.stringify({
      keys: [{
        ...keyPair.publicKey.export({ format: 'jwk' }),
        kid: 'test-kid-1', alg: 'RS256', use: 'sig',
      }],
    });
    const mintIdToken = (overrides = {}) => {
      const now = Math.floor(Date.now() / 1000);
      const header = { alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' };
      const payload = {
        iss: 'https://accounts.google.com',
        aud: CLIENT_ID,
        exp: now + 3600,
        iat: now,
        email_verified: 'true',
        email: EMAIL,
        sub: '12345',
        ...overrides,
      };
      const input = Buffer.from(JSON.stringify(header)).toString('base64url') +
        '.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
      return input + '.' +
        sign('RSA-SHA256', Buffer.from(input), keyPair.privateKey).toString('base64url');
    };
    const goodToken = () => mintIdToken();

    const configureAuth = () => {
      store.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID;
      store.AVAILABLE_GMAILS = 'other@example.com, ' + EMAIL;
      store.GOOGLE_JWKS_JSON = TEST_JWKS;
    };

    const mockNoFetch = () => {
      global.UrlFetchApp = {
        fetch: vi.fn(() => {
          throw new Error('UrlFetch must not be called');
        }),
      };
    };

    it('extractIdToken_ prefers the Bearer header and falls back to the parameter', () => {
      expect(
        Code.extractIdToken_({ headers: { Authorization: 'Bearer abc' }, parameter: {} })
      ).toBe('abc');
      expect(Code.extractIdToken_({ parameter: { id_token: 'xyz' } })).toBe('xyz');
      expect(Code.extractIdToken_({})).toBe('');
      expect(Code.extractIdToken_(null)).toBe('');
    });

    it('verifies a good token locally with no UrlFetch', () => {
      configureAuth();
      mockNoFetch();
      expect(Code.verifyGoogleIdTokenOrThrow_(goodToken())).toEqual({
        email: EMAIL,
        sub: '12345',
      });
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('serves a repeat verification from the cache without fetching', () => {
      configureAuth();
      mockNoFetch();
      const token = goodToken();
      const cacheStore = new Map();
      global.CacheService = {
        getScriptCache: () => ({
          get: (key) => (cacheStore.has(key) ? cacheStore.get(key) : null),
          put: (key, value) => cacheStore.set(key, value),
        }),
      };
      try {
        expect(Code.verifyGoogleIdTokenOrThrow_(token)).toEqual({
          email: EMAIL,
          sub: '12345',
        });
        // Even with the signing keys gone, the cached verification
        // serves the repeat request.
        delete store.GOOGLE_JWKS_JSON;
        expect(Code.verifyGoogleIdTokenOrThrow_(token)).toEqual({
          email: EMAIL,
          sub: '12345',
        });
        expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
        // A different token is a different cache entry and is
        // verified locally once the keys are back.
        store.GOOGLE_JWKS_JSON = TEST_JWKS;
        Code.verifyGoogleIdTokenOrThrow_(mintIdToken({ sub: '67890' }));
        expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      } finally {
        delete global.CacheService;
      }
    });

    it('re-checks the allowed list on a cache hit', () => {
      configureAuth();
      mockNoFetch();
      const token = goodToken();
      const cacheStore = new Map();
      global.CacheService = {
        getScriptCache: () => ({
          get: (key) => (cacheStore.has(key) ? cacheStore.get(key) : null),
          put: (key, value) => cacheStore.set(key, value),
        }),
      };
      try {
        Code.verifyGoogleIdTokenOrThrow_(token);
        store.AVAILABLE_GMAILS = 'other@example.com';
        expect(() => Code.verifyGoogleIdTokenOrThrow_(token)).toThrow(
          'forbidden email'
        );
        expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      } finally {
        delete global.CacheService;
      }
    });

    it('does not trust a cached verification past the token expiry', () => {
      configureAuth();
      mockNoFetch();
      const token = mintIdToken({ exp: Math.floor(Date.now() / 1000) + 120 });
      const cacheStore = new Map();
      global.CacheService = {
        getScriptCache: () => ({
          get: (key) => (cacheStore.has(key) ? cacheStore.get(key) : null),
          put: (key, value) => cacheStore.set(key, value),
        }),
      };
      Code.verifyGoogleIdTokenOrThrow_(token);
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      // Two hundred seconds later the cached entry's exp has
      // passed, so the token is verified again locally — and
      // rejected as expired.
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() + 200 * 1000);
      try {
        expect(() => Code.verifyGoogleIdTokenOrThrow_(token)).toThrow(
          'token expired'
        );
        expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
        delete global.CacheService;
      }
    });

    it('rejects bad tokens for each reason', () => {
      configureAuth();
      mockNoFetch();
      const good = goodToken();
      const parts = good.split('.');
      const tampered = parts[0] + '.' + parts[1] + '.' +
        (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
      const cases = [
        [mintIdToken({ iss: 'https://evil.example' }), 'invalid iss'],
        [mintIdToken({ aud: 'other' }), 'invalid aud'],
        [mintIdToken({ exp: 1 }), 'token expired'],
        [mintIdToken({ email_verified: 'false' }), 'email not verified'],
        [mintIdToken({ email: '' }), 'missing email'],
        [mintIdToken({ email: 'nope@example.com' }), 'forbidden email'],
        [tampered, 'token verification failed'],
        ['not-a-jwt', 'token verification failed'],
      ];
      for (const [token, message] of cases) {
        expect(() => Code.verifyGoogleIdTokenOrThrow_(token)).toThrow(message);
      }
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
      expect(() => Code.verifyGoogleIdTokenOrThrow_('')).toThrow('missing id token');
      delete store.GOOGLE_OAUTH_CLIENT_ID;
      expect(() => Code.verifyGoogleIdTokenOrThrow_(good)).toThrow(
        'missing GOOGLE_OAUTH_CLIENT_ID'
      );
    });

    it('fetches and caches the JWKS once for an unknown kid, then fails closed', () => {
      configureAuth();
      delete store.GOOGLE_JWKS_JSON;
      const token = goodToken();
      global.UrlFetchApp = {
        fetch: vi.fn((url) => {
          expect(String(url)).toBe('https://www.googleapis.com/oauth2/v3/certs');
          return {
            getResponseCode: () => 200,
            getContentText: () => TEST_JWKS,
          };
        }),
      };
      expect(Code.verifyGoogleIdTokenOrThrow_(token)).toEqual({
        email: EMAIL,
        sub: '12345',
      });
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
      expect(store.GOOGLE_JWKS_JSON).toBe(TEST_JWKS);
      // The cached keys serve the next verification with no fetch.
      mockNoFetch();
      expect(Code.verifyGoogleIdTokenOrThrow_(mintIdToken({ sub: '67890' })))
        .toEqual({ email: EMAIL, sub: '67890' });
      // With no cached keys and the fetch failing, verification
      // fails closed instead of falling back anywhere.
      delete store.GOOGLE_JWKS_JSON;
      expect(() => Code.verifyGoogleIdTokenOrThrow_(token)).toThrow(
        'token verification failed'
      );
    });

    it('doGet serves data with a valid id token', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({ parameter: { id_token: goodToken() } });
      expect(lastJson().ok).toBe(true);
    });

    it('doGet rejects a missing token with 401 and a forbidden email with 403', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      Code.doGet({ parameter: {} });
      expect(lastJson()).toEqual({ ok: false, status: 401, error: 'missing id token' });
      Code.doGet({ parameter: { id_token: mintIdToken({ email: 'nope@example.com' }) } });
      expect(lastJson().status).toBe(403);
    });

    it('doGet serves data with a valid share token and reports its expiry', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      const token = Code.issueShareSession_().share_token;
      Code.doGet({ parameter: { share_token: token } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json._share.expires_at).toBe(store.SHARE_EXPIRES_AT);
      Code.doGet({ parameter: { share_token: 'bogus' } });
      expect(lastJson().status).toBe(401);
    });

    it('issue_share and revoke_share require an id token', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      Code.doGet({ parameter: { action: 'issue_share' } });
      expect(lastJson().status).toBe(401);
      Code.doGet({ parameter: { action: 'issue_share', id_token: goodToken() } });
      const issued = lastJson();
      expect(issued.ok).toBe(true);
      expect(issued.share_token).toMatch(/^[0-9a-f]{64}$/);
      Code.doGet({ parameter: { action: 'revoke_share', id_token: goodToken() } });
      expect(lastJson()).toEqual({ ok: true, revoked: true });
    });

    it('rejects data requests while auth is not configured', () => {
      setProperty(PROPERTY_ID);
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({ parameter: {} });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().status).toBe(401);
    });

    it('owner sessions: exchange issues a 30-day token that serves data', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      Code.doGet({ parameter: { action: 'exchange_session' } });
      expect(lastJson().status).toBe(401);
      Code.doGet({ parameter: { action: 'exchange_session', id_token: goodToken() } });
      const issued = lastJson();
      expect(issued.ok).toBe(true);
      expect(issued.session_token).toMatch(/^[0-9a-f]{64}$/);
      expect(issued.ttl_seconds).toBe(30 * 24 * 60 * 60);
      expect(JSON.parse(store.OWNER_SESSIONS)[Code.hashShareToken_(issued.session_token)]).toBe(issued.expires_at);
      expect(store.OWNER_TOKEN_HASH).toBeUndefined();
      Code.doGet({ parameter: { session_token: issued.session_token } });
      expect(lastJson().ok).toBe(true);
      Code.doGet({ parameter: { session_token: 'bogus' } });
      expect(lastJson()).toEqual({ ok: false, status: 401, error: 'session expired or invalid' });
    });

    it('owner sessions: revoke clears the token and issue_share accepts a session', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      const token = Code.issueOwnerSession_().session_token;
      expect(Code.validateOwnerToken_(token)).not.toBeNull();
      Code.doGet({ parameter: { action: 'issue_share', session_token: token } });
      expect(lastJson().share_token).toMatch(/^[0-9a-f]{64}$/);
      Code.doGet({ parameter: { action: 'revoke_session', session_token: token } });
      expect(lastJson()).toEqual({ ok: true, revoked: true });
      expect(Code.validateOwnerToken_(token)).toBeNull();
    });

    it('owner sessions: revoke_session requires the live session token', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      const token = Code.issueOwnerSession_().session_token;
      Code.doGet({ parameter: { action: 'revoke_session' } });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().status).toBe(401);
      expect(Code.validateOwnerToken_(token)).not.toBeNull();
      Code.doGet({ parameter: { action: 'revoke_session', session_token: 'bogus' } });
      expect(lastJson().ok).toBe(false);
      expect(Code.validateOwnerToken_(token)).not.toBeNull();
    });

    it('owner sessions: a second session does not invalidate the first', () => {
      setProperty(PROPERTY_ID);
      configureAuth();
      mockNoFetch();
      mockHistorySheet({ blog_pages: BLOG_PAGES_TAB });
      const first = Code.issueOwnerSession_().session_token;
      const second = Code.issueOwnerSession_().session_token;
      expect(second).not.toBe(first);
      expect(Code.validateOwnerToken_(first)).not.toBeNull();
      expect(Code.validateOwnerToken_(second)).not.toBeNull();
      expect(Object.keys(JSON.parse(store.OWNER_SESSIONS))).toHaveLength(2);
      Code.doGet({ parameter: { session_token: first } });
      expect(lastJson().ok).toBe(true);
      Code.doGet({ parameter: { session_token: second } });
      expect(lastJson().ok).toBe(true);
    });

    it('owner sessions: logout revokes only its own session', () => {
      setProperty(PROPERTY_ID);
      const first = Code.issueOwnerSession_().session_token;
      const second = Code.issueOwnerSession_().session_token;
      Code.doGet({ parameter: { action: 'revoke_session', session_token: first } });
      expect(lastJson()).toEqual({ ok: true, revoked: true });
      expect(Code.validateOwnerToken_(first)).toBeNull();
      expect(Code.validateOwnerToken_(second)).not.toBeNull();
      // A revoke without a token identifies no session and
      // must not clear the remaining one.
      Code.revokeOwnerSession_();
      expect(Code.validateOwnerToken_(second)).not.toBeNull();
      Code.revokeOwnerSession_(second);
      expect(Code.validateOwnerToken_(second)).toBeNull();
    });

    it('owner sessions: a legacy single token still validates and migrates on issue', () => {
      const legacyToken = 'legacy-owner-token';
      const legacyExpires = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
      store.OWNER_TOKEN_HASH = Code.hashShareToken_(legacyToken);
      store.OWNER_EXPIRES_AT = legacyExpires;
      // Validates against the old keys before any new session exists.
      expect(Code.validateOwnerToken_(legacyToken)).toEqual({ expires_at: legacyExpires });
      // Issuing a new session migrates the legacy one into the map
      // instead of overwriting it, and removes the legacy keys.
      const issued = Code.issueOwnerSession_();
      expect(Code.validateOwnerToken_(legacyToken)).toEqual({ expires_at: legacyExpires });
      expect(Code.validateOwnerToken_(issued.session_token)).not.toBeNull();
      expect(store.OWNER_TOKEN_HASH).toBeUndefined();
      expect(store.OWNER_EXPIRES_AT).toBeUndefined();
      const map = JSON.parse(store.OWNER_SESSIONS);
      expect(map[Code.hashShareToken_(legacyToken)]).toBe(legacyExpires);
      expect(map[Code.hashShareToken_(issued.session_token)]).toBe(issued.expires_at);
      // Revoking the migrated legacy session leaves the new one live.
      Code.revokeOwnerSession_(legacyToken);
      expect(Code.validateOwnerToken_(legacyToken)).toBeNull();
      expect(Code.validateOwnerToken_(issued.session_token)).not.toBeNull();
    });

    it('owner sessions: an expired legacy token and expired map entries are rejected', () => {
      const legacyToken = 'expired-legacy-token';
      store.OWNER_TOKEN_HASH = Code.hashShareToken_(legacyToken);
      store.OWNER_EXPIRES_AT = '2000-01-01T00:00:00.000Z';
      expect(Code.validateOwnerToken_(legacyToken)).toBeNull();
      const token = 'expired-map-token';
      store.OWNER_SESSIONS = JSON.stringify({
        [Code.hashShareToken_(token)]: '2000-01-01T00:00:00.000Z',
      });
      expect(Code.validateOwnerToken_(token)).toBeNull();
      // Issuing prunes the expired entry instead of carrying it over.
      const issued = Code.issueOwnerSession_();
      const map = JSON.parse(store.OWNER_SESSIONS);
      expect(Object.keys(map)).toEqual([Code.hashShareToken_(issued.session_token)]);
    });

    it('owner sessions: a corrupt OWNER_SESSIONS value does not break issue or validate', () => {
      store.OWNER_SESSIONS = 'not-json{';
      const issued = Code.issueOwnerSession_();
      expect(Code.validateOwnerToken_(issued.session_token)).not.toBeNull();
    });

    it('share sessions: reissuing still invalidates the previous share link', () => {
      const first = Code.issueShareSession_().share_token;
      const second = Code.issueShareSession_().share_token;
      expect(second).not.toBe(first);
      expect(Code.validateShareToken_(first)).toBeNull();
      expect(Code.validateShareToken_(second)).not.toBeNull();
      // Owner sessions are stored separately and are untouched.
      const owner = Code.issueOwnerSession_().session_token;
      Code.issueShareSession_();
      expect(Code.validateOwnerToken_(owner)).not.toBeNull();
    });

    it('private actions fail closed when auth properties are unset', () => {
      // No configureAuth(): GOOGLE_OAUTH_CLIENT_ID / AVAILABLE_GMAILS unset.
      setProperty(PROPERTY_ID);
      Code.doGet({ parameter: { action: 'sns_detail' } });
      expect(lastJson().ok).toBe(false);
      expect(lastJson().status).toBe(401);
    });
  });

  describe('doGet action=music_count', () => {
    const mockCache = () => {
      const entries = {};
      global.CacheService = {
        getScriptCache: () => ({
          get: (key) => (key in entries ? entries[key] : null),
          put: (key, value) => {
            entries[key] = value;
          },
        }),
      };
      return entries;
    };

    const mockCountFetch = (count) =>
      mockFetch(200, {
        rows: [{ metricValues: [{ value: String(count) }] }],
        rowCount: 1,
      });

    it('returns the cumulative music_play count without any token', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockCountFetch(85);
      Code.doGet({ parameter: { action: 'music_count' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.action).toBe('music_count');
      expect(json.count).toBe(85);
      expect(typeof json.updated_at).toBe('string');

      const [url, options] = global.UrlFetchApp.fetch.mock.calls[0];
      expect(url).toBe(
        'https://analyticsdata.googleapis.com/v1beta/properties/' +
          PROPERTY_ID +
          ':runReport'
      );
      const body = JSON.parse(options.payload);
      expect(body.dateRanges).toEqual([{ startDate: '2026-11-08', endDate: 'today' }]);
      expect(body.metrics).toEqual([{ name: 'eventCount' }]);
      expect(body.dimensions).toEqual([]);
      expect(body.dimensionFilter).toEqual({
        filter: {
          fieldName: 'eventName',
          stringFilter: { matchType: 'EXACT', value: 'music_play', caseSensitive: false },
        },
      });
    });

    it('stays public while authentication is configured', () => {
      setProperty(PROPERTY_ID);
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      mockCache();
      mockCountFetch(12);
      Code.doGet({ parameter: { action: 'music_count' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.count).toBe(12);
      // The only network call is the GA4 report itself.
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    });

    it('serves the second call from CacheService without refetching', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockCountFetch(30);
      Code.doGet({ parameter: { action: 'music_count' } });
      const first = lastJson();
      Code.doGet({ parameter: { action: 'music_count' } });
      const second = lastJson();
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
      expect(second.count).toBe(30);
      expect(second.updated_at).toBe(first.updated_at);
    });

    it('reports zero when GA4 has no music_play rows yet', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockFetch(200, { rows: [], rowCount: 0 });
      Code.doGet({ parameter: { action: 'music_count' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.count).toBe(0);
    });

    it('returns an error when the GA4 request fails', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockFetch(500, { error: { message: 'boom' } });
      Code.doGet({ parameter: { action: 'music_count' } });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.status).toBe(502);
    });

    it('keeps other actions behind the gate', () => {
      setProperty(PROPERTY_ID);
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      mockCache();
      mockCountFetch(1);
      Code.doGet({ parameter: {} });
      expect(lastJson().status).toBe(401);
    });
  });

  describe('doGet action=top_articles', () => {
    const mockCache = () => {
      const entries = {};
      global.CacheService = {
        getScriptCache: () => ({
          get: (key) => (key in entries ? entries[key] : null),
          put: (key, value) => {
            entries[key] = value;
          },
        }),
      };
      return entries;
    };

    const row = (path, views) => ({
      dimensionValues: [{ value: path }],
      metricValues: [{ value: String(views) }],
    });

    const ID_A = '1zNCqYU6xAzU3hft36Eh9oemWf6rA0yl2Hu2gPf2KI_Q';
    const ID_B = '1ORcobKE3DfRrSUV6yMUodfVQgiL1ouKaCTWKTEFUR6A';

    it('merges the split article paths and ranks by views', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockFetch(200, {
        rows: [
          row('/blog/' + ID_A, 100),
          row('/' + ID_A, 50),
          row('/blog/' + ID_B, 120),
          row('/list-of-stuff/', 999),
          row('/', 500),
        ],
        rowCount: 5,
      });
      Code.doGet({ parameter: { action: 'top_articles' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.action).toBe('top_articles');
      expect(json.days).toBe(28);
      expect(json.articles).toEqual([
        { id: ID_A, views: 150 },
        { id: ID_B, views: 120 },
      ]);
      expect(typeof json.updated_at).toBe('string');

      const [url, options] = global.UrlFetchApp.fetch.mock.calls[0];
      expect(url).toBe(
        'https://analyticsdata.googleapis.com/v1beta/properties/' +
          PROPERTY_ID +
          ':runReport'
      );
      const body = JSON.parse(options.payload);
      expect(body.dateRanges).toEqual([
        { startDate: '28daysAgo', endDate: 'today' },
      ]);
      expect(body.metrics).toEqual([{ name: 'screenPageViews' }]);
      expect(body.dimensions).toEqual([{ name: 'pagePath' }]);
    });

    it('stays public while authentication is configured', () => {
      setProperty(PROPERTY_ID);
      store.GOOGLE_OAUTH_CLIENT_ID = 'client-id';
      store.AVAILABLE_GMAILS = 'owner@example.com';
      mockCache();
      mockFetch(200, { rows: [row('/blog/' + ID_B, 7)], rowCount: 1 });
      Code.doGet({ parameter: { action: 'top_articles' } });
      const json = lastJson();
      expect(json.ok).toBe(true);
      expect(json.articles).toEqual([{ id: ID_B, views: 7 }]);
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    });

    it('serves the second call from CacheService without refetching', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockFetch(200, { rows: [row('/blog/' + ID_A, 30)], rowCount: 1 });
      Code.doGet({ parameter: { action: 'top_articles' } });
      const first = lastJson();
      Code.doGet({ parameter: { action: 'top_articles' } });
      const second = lastJson();
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
      expect(second.articles).toEqual(first.articles);
      expect(second.updated_at).toBe(first.updated_at);
    });

    it('returns an error when the GA4 request fails', () => {
      setProperty(PROPERTY_ID);
      mockCache();
      mockFetch(500, { error: { message: 'boom' } });
      Code.doGet({ parameter: { action: 'top_articles' } });
      const json = lastJson();
      expect(json.ok).toBe(false);
      expect(json.status).toBe(502);
    });
  });
});
