// The two answers in a fixed form (outputSchema): get_usage_analytics and get_usage_by_user. Made-up data only.
import { Ajv } from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import { createTelgeaGateway, OUTPUT_NOT_IN_FORM_NOTE, telgeaToolCatalog, type GatewayJsonObject } from '../src/gateway.js';

const KEY = 'qqqqwwwwzzzzxxxx1';
const TEAM = '33333333-3333-4333-8333-333333333333';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

const NOVEMBER = {
  usage: {
    data: [
      { interval: '2026-10', usage: { total: 3_000, Europe: 2_000, 'North America': 1_000 } },
      { interval: '2026-11', usage: { total: 5_000, Europe: 5_000 } },
    ],
    voice: [
      { interval: '2026-10', usage: { local: 600, international: 60, total: 660 } },
      { interval: '2026-11', usage: { local: 300, international: 0, total: 300 } },
    ],
    sms: [{ interval: '2026-11', usage: { local: 4, international: 1, total: 5 } }],
  },
  metadata: {
    data: { highest: { interval: '2026-11', usage: { total: 5_000, Europe: 5_000 } }, lowest: { interval: '2026-10', usage: { total: 3_000 } }, average: { total: 4_000 } },
    voice: { highest: { interval: '2026-10', usage: { local: 600, international: 60, total: 660 } }, lowest: null, average: { local: 450, international: 30, total: 480 } },
    sms: { highest: { interval: '2026-11', usage: { local: 4, international: 1, total: 5 } }, lowest: null, average: { local: 4, international: 1, total: 5 } },
  },
};

function validator(tool: string) {
  const schema = telgeaToolCatalog.find(entry => entry.name === tool)!.outputSchema!;
  expect(schema.type).toBe('object');
  return new Ajv({ strict: true }).compile(structuredClone(schema) as object);
}

/** A person's monthly usage, by their number n: n GB-ish of data, n minutes of calls, and so on. */
function usageOf(n: number) {
  return {
    usage: {
      data: [{ interval: '2026-11', usage: { total: n * 1_000, Europe: n * 900, Asia: n * 100 } }],
      voice: [{ interval: '2026-11', usage: { local: n * 60, international: (10 - n) * 6, total: n * 60 + (10 - n) * 6 } }],
      sms: [{ interval: '2026-11', usage: { local: n, international: 0, total: n } }],
    },
    metadata: {},
  };
}

/** Subscriptions for `people` (1-based numbers), and analytics answered by `analytics`. */
function telgea(people: number[], analytics: (n: number) => Response = n => json(usageOf(n)), status = (_n: number) => 'ACTIVE') {
  return vi.fn<typeof fetch>(async url => {
    const address = new URL(String(url));
    if (address.pathname === '/v1/user-plans') {
      const page = Number(address.searchParams.get('page'));
      const size = Number(address.searchParams.get('pageSize'));
      const items = people.slice((page - 1) * size, page * size).map(n => ({
        id: `p${n}`,
        userId: uid(n),
        firstName: `Person`,
        lastName: `${n}`,
        email: `person${n}@example.com`,
        status: status(n),
        teamId: n % 2 === 0 ? TEAM : null,
        teamName: n % 2 === 0 ? 'Sales' : null,
        localPhoneNumber: '+4500000000',
      }));
      return json({ page, pageSize: size, itemsCount: people.length, items });
    }
    if (address.pathname === '/v1/analytics') {
      const user = address.searchParams.get('userId');
      if (!user) return json(NOVEMBER);
      return analytics(Number(user.slice(-12)));
    }
    return json({}, 404);
  });
}

const call = (fetchImpl: typeof fetch, tool: string, input: GatewayJsonObject) => createTelgeaGateway({ apiKey: KEY, fetchImpl }).callTool(tool, input);

describe('get_usage_analytics in a fixed form', () => {
  it('gives totals over the whole window, one row per interval and data per region, and fits its form', async () => {
    const result = await call(telgea([]), 'get_usage_analytics', { startDate: '2026-10-01', endDate: '2026-11-30', interval: 'month' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(validator('get_usage_analytics')(data)).toBe(true);
    expect(data).toMatchObject({
      period: { from: '2026-10-01', to: '2026-11-30' },
      interval: 'month',
      userId: null,
      msisdn: null,
      countryIsoCode: null,
      complete: true,
      totals: {
        dataBytes: 8_000,
        voiceSeconds: 960,
        voiceLocalSeconds: 900,
        voiceInternationalSeconds: 60,
        smsCount: 5,
        smsLocalCount: 4,
        smsInternationalCount: 1,
      },
      dataByRegion: [
        { region: 'Europe', bytes: 7_000 },
        { region: 'North America', bytes: 1_000 },
      ],
      intervalCount: 2,
      intervals: [
        { interval: '2026-10', dataBytes: 3_000, voiceSeconds: 660, voiceInternationalSeconds: 60, smsCount: null, smsInternationalCount: null },
        { interval: '2026-11', dataBytes: 5_000, voiceSeconds: 300, voiceInternationalSeconds: 0, smsCount: 5, smsInternationalCount: 1 },
      ],
    });
    // Telgea's own buckets stay, and the highest and lowest interval are no longer dropped.
    expect(data.usage).toEqual(NOVEMBER.usage);
    expect((data.metadata as { data: unknown }).data).toEqual(NOVEMBER.metadata.data);
    // The text holds exactly the structured data.
    expect(result.content[0]!.text).toBe(`Telgea usage.\n\n${JSON.stringify(data)}`);
  });

  it('says it is not complete, with null totals, when Telgea leaves a series out', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json({ usage: { data: NOVEMBER.usage.data }, metadata: {} }));
    const result = await call(fetchImpl, 'get_usage_analytics', { startDate: '2026-10-01', endDate: '2026-11-30', interval: 'month' });
    const data = result.structuredContent as Record<string, unknown>;
    expect(validator('get_usage_analytics')(data)).toBe(true);
    expect(data.complete).toBe(false);
    expect(data.totals).toMatchObject({ dataBytes: 8_000, voiceSeconds: null, smsCount: null });
    // What Telgea left out is there as null, not left out.
    expect(data.usage).toEqual({ data: NOVEMBER.usage.data, voice: null, sms: null });
    expect(data.metadata).toEqual({ data: null, voice: null, sms: null });
  });

  it('passes an answer that does not fit its form on as text only, without structuredContent', async () => {
    // A key Telgea's number happens to spell: the number is redacted to a text, so the answer no longer fits.
    const key = '4719352860471935';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      json({ usage: { data: [{ interval: '2026-11', usage: { total: Number(key) } }], voice: [], sms: [] }, metadata: {} }),
    );
    const result = await createTelgeaGateway({ apiKey: key, fetchImpl }).callTool('get_usage_analytics', {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      interval: 'month',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]!.text).toContain(OUTPUT_NOT_IN_FORM_NOTE);
    expect(result.content[0]!.text).not.toContain(key);
  });
});

describe('get_usage_by_user', () => {
  it('ranks everyone by data, keeps every measure in each row, and totals everyone read', async () => {
    const fetchImpl = telgea([3, 1, 2]);
    const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30', limit: 2 });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, unknown>;
    expect(validator('get_usage_by_user')(data)).toBe(true);
    expect(data).toEqual({
      period: { from: '2026-11-01', to: '2026-11-30' },
      sortBy: 'data',
      complete: true,
      totals: {
        dataBytes: 6_000,
        voiceSeconds: 360 + 144,
        voiceLocalSeconds: 360,
        voiceInternationalSeconds: 144,
        smsCount: 6,
        smsLocalCount: 6,
        smsInternationalCount: 0,
      },
      personCount: 3,
      readCount: 3,
      rowCount: 2,
      people: [
        {
          userId: uid(3),
          name: 'Person 3',
          email: 'person3@example.com',
          teamId: null,
          teamName: null,
          status: 'ACTIVE',
          dataBytes: 3_000,
          dataByRegion: [
            { region: 'Europe', bytes: 2_700 },
            { region: 'Asia', bytes: 300 },
          ],
          voiceSeconds: 180 + 42,
          voiceInternationalSeconds: 42,
          smsCount: 3,
          smsInternationalCount: 0,
        },
        expect.objectContaining({ userId: uid(2), name: 'Person 2', teamId: TEAM, teamName: 'Sales', dataBytes: 2_000 }),
      ],
    });
    // One list page and one monthly analytics request per person, nothing else.
    const paths = fetchImpl.mock.calls.map(([url]) => new URL(String(url)));
    expect(paths.filter(url => url.pathname === '/v1/user-plans')).toHaveLength(1);
    const analytics = paths.filter(url => url.pathname === '/v1/analytics');
    expect(analytics).toHaveLength(3);
    for (const url of analytics) expect(url.searchParams.get('interval')).toBe('month');
  });

  it('sorts by international calls when asked, and filters by team', async () => {
    const sorted = await call(telgea([1, 2, 3]), 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30', sortBy: 'internationalVoice' });
    expect((sorted.structuredContent as { people: Array<{ userId: string }> }).people.map(p => p.userId)).toEqual([uid(1), uid(2), uid(3)]);
    const team = await call(telgea([1, 2, 3, 4]), 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30', teamId: TEAM });
    const data = team.structuredContent as { personCount: number; people: Array<{ userId: string }> };
    expect(data.personCount).toBe(2);
    expect(data.people.map(p => p.userId)).toEqual([uid(4), uid(2)]);
  });

  it('is not complete when a person’s usage cannot be read, and leaves that person out', async () => {
    const result = await call(
      telgea([1, 2, 3], n => (n === 2 ? json({ title: 'boom' }, 500) : json(usageOf(n)))),
      'get_usage_by_user',
      { startDate: '2026-11-01', endDate: '2026-11-30' },
    );
    const data = result.structuredContent as Record<string, unknown>;
    expect(validator('get_usage_by_user')(data)).toBe(true);
    expect(data).toMatchObject({ complete: false, personCount: 3, readCount: 2, rowCount: 2, totals: { dataBytes: 4_000 } });
  });

  it('stops sending at Telgea’s request limit', async () => {
    const people = Array.from({ length: 20 }, (_, i) => i + 1);
    const fetchImpl = telgea(people, n => (n >= 3 ? json({ title: 'slow down' }, 429) : json(usageOf(n))));
    const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' });
    const data = result.structuredContent as Record<string, unknown>;
    expect(data.complete).toBe(false);
    expect(data.readCount).toBe(2);
    // At most the requests already in flight when the limit came back.
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/v1/analytics')).length).toBeLessThan(10);
  });

  it('fails the call with the request limit when nobody could be read', async () => {
    const result = await call(telgea([1, 2, 3], () => json({ title: 'slow down' }, 429)), 'get_usage_by_user', {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 429 });
  });

  it('reads at most 100 people, those with a subscription in service first, and then says it is not complete', async () => {
    const people = Array.from({ length: 120 }, (_, i) => i + 1);
    const fetchImpl = telgea(people, n => json(usageOf(n % 10)), n => (n <= 20 ? 'INACTIVE' : 'ACTIVE'));
    const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' });
    const data = result.structuredContent as Record<string, unknown>;
    expect(validator('get_usage_by_user')(data)).toBe(true);
    expect(data).toMatchObject({ complete: false, personCount: 120, readCount: 100, rowCount: 10 });
    const asked = fetchImpl.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter(url => url.pathname === '/v1/analytics')
      .map(url => Number(url.searchParams.get('userId')!.slice(-12)));
    expect(asked).toHaveLength(100);
    expect(asked.filter(n => n <= 20)).toEqual([]);
  });

  it('is not complete when Telgea counts more subscriptions than it listed, or lists one without a user', async () => {
    const short = vi.fn<typeof fetch>(async url => {
      const address = new URL(String(url));
      if (address.pathname === '/v1/user-plans') {
        return json({ page: 1, pageSize: 50, itemsCount: 7, items: [{ userId: uid(1), firstName: 'Person', lastName: '1', status: 'ACTIVE' }, { firstName: 'No', lastName: 'User' }] });
      }
      return json(usageOf(1));
    });
    const data = (await call(short, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' })).structuredContent as Record<string, unknown>;
    expect(validator('get_usage_by_user')(data)).toBe(true);
    expect(data).toMatchObject({ complete: false, personCount: 1, readCount: 1 });
  });

  it('stops at once and fails the call when Telgea refuses the key or the usage', async () => {
    const people = Array.from({ length: 30 }, (_, i) => i + 1);
    const fetchImpl = telgea(people, () => json({ title: 'forbidden' }, 403));
    const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.failure).toEqual({ httpStatus: 403 });
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/v1/analytics')).length).toBeLessThanOrEqual(5);
  });

  it('fails the call, sending no usage request, when a later page of subscriptions is refused or throttled', async () => {
    for (const status of [401, 403, 429]) {
      const people = Array.from({ length: 80 }, (_, i) => i + 1);
      const inner = telgea(people);
      const fetchImpl = vi.fn<typeof fetch>(async (url, init) =>
        new URL(String(url)).searchParams.get('page') === '2' ? json({ title: 'no' }, status) : inner(url, init),
      );
      const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' });
      expect(result.isError, String(status)).toBe(true);
      expect(result.failure).toEqual({ httpStatus: status });
      expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/v1/analytics'))).toHaveLength(0);
    }
  });

  it('is not complete, but still answers, when a later page of subscriptions fails otherwise', async () => {
    const people = Array.from({ length: 80 }, (_, i) => i + 1);
    const inner = telgea(people);
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) =>
      new URL(String(url)).searchParams.get('page') === '2' ? json({ title: 'down' }, 503) : inner(url, init),
    );
    const data = (await call(fetchImpl, 'get_usage_by_user', { startDate: '2026-11-01', endDate: '2026-11-30' })).structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({ complete: false, personCount: 50, readCount: 50 });
  });

  it('refuses a window longer than a year before anything is sent', async () => {
    const fetchImpl = telgea([1]);
    const result = await call(fetchImpl, 'get_usage_by_user', { startDate: '2025-01-01', endDate: '2026-11-30' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
