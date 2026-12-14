import { z } from 'zod/v4';
import { TelgeaAnswerError } from '../errors.js';
import type { TelgeaGatewayClient } from './gateway-client.js';

/**
 * Usage in a fixed form (MCP outputSchema): totals over the whole window, and
 * people ranked by what they used. Built only from Telgea's aggregated
 * analytics (GET /v1/analytics), never from single calls or messages, so no
 * counterparty, time of a call or record id is ever read or passed on.
 * Nothing is kept between calls.
 */

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** The number fields of an object; anything else is dropped. */
function onlyNumbers(object: Json): Record<string, number> {
  return Object.fromEntries(Object.entries(object).filter((entry): entry is [string, number] => finite(entry[1]) !== undefined));
}

/** One bucket of Telgea's metadata (highest or lowest interval), or null when it is not one. */
function metaBucket(value: unknown): { interval: string; usage: Record<string, number> } | null {
  const bucket = asObject(value);
  const usage = asObject(bucket?.usage);
  return bucket && typeof bucket.interval === 'string' && usage ? { interval: bucket.interval, usage: onlyNumbers(usage) } : null;
}

/**
 * Telgea's own buckets and metadata, in fixed form: every series and every summary is there, null when Telgea did
 * not give it in the form of one; only numbers are kept in a bucket.
 */
export function telgeaBuckets(answer: unknown, buckets: ReturnType<typeof usageTotals>['buckets']) {
  const metadata = asObject(asObject(answer)?.metadata);
  const summary = (name: 'data' | 'voice' | 'sms') => {
    const entry = asObject(metadata?.[name]);
    if (!entry) return null;
    const average = asObject(entry.average);
    return { highest: metaBucket(entry.highest), lowest: metaBucket(entry.lowest), average: average ? onlyNumbers(average) : null };
  };
  return {
    usage: { data: buckets.data, voice: buckets.voice, sms: buckets.sms },
    metadata: { data: summary('data'), voice: summary('voice'), sms: summary('sms') },
  };
}

/** One series of Telgea's analytics (data, voice or sms) as its buckets, or null when the answer did not hold it. */
function series(answer: Json | undefined, name: 'data' | 'voice' | 'sms'): Array<{ interval: string; usage: Json }> | null {
  const list = asObject(answer?.usage)?.[name];
  if (!Array.isArray(list)) return null;
  const out: Array<{ interval: string; usage: Json }> = [];
  for (const entry of list) {
    const bucket = asObject(entry);
    const usage = asObject(bucket?.usage);
    if (!bucket || typeof bucket.interval !== 'string' || !usage) return null;
    out.push({ interval: bucket.interval, usage: onlyNumbers(usage) });
  }
  return out;
}

/** The sum of one field over a series; null when the series is missing or a bucket lacks the number. */
function sum(buckets: Array<{ usage: Json }> | null, field: string): number | null {
  if (!buckets) return null;
  let total = 0;
  for (const bucket of buckets) {
    const value = finite(bucket.usage[field]);
    if (value === undefined) return null;
    total += value;
  }
  return total;
}

/** Data per region over the window, the most first (region names as Telgea gives them; `total` is not a region). */
function regions(buckets: Array<{ usage: Json }> | null): Array<{ region: string; bytes: number }> | null {
  if (!buckets) return null;
  const byRegion = new Map<string, number>();
  for (const bucket of buckets) {
    for (const [region, value] of Object.entries(bucket.usage)) {
      const bytes = finite(value);
      if (region === 'total' || bytes === undefined) continue;
      byRegion.set(region, (byRegion.get(region) ?? 0) + bytes);
    }
  }
  return [...byRegion.entries()]
    .map(([region, bytes]) => ({ region, bytes }))
    .sort((a, b) => b.bytes - a.bytes || a.region.localeCompare(b.region));
}

export interface UsageTotals {
  dataBytes: number | null;
  voiceSeconds: number | null;
  voiceLocalSeconds: number | null;
  voiceInternationalSeconds: number | null;
  smsCount: number | null;
  smsLocalCount: number | null;
  smsInternationalCount: number | null;
}

/** Totals of one analytics answer, and whether it held all three series. */
export function usageTotals(answer: unknown): {
  totals: UsageTotals;
  dataByRegion: Array<{ region: string; bytes: number }> | null;
  complete: boolean;
  buckets: { data: Array<{ interval: string; usage: Json }> | null; voice: Array<{ interval: string; usage: Json }> | null; sms: Array<{ interval: string; usage: Json }> | null };
} {
  const object = asObject(answer);
  const data = series(object, 'data');
  const voice = series(object, 'voice');
  const sms = series(object, 'sms');
  const totals: UsageTotals = {
    dataBytes: sum(data, 'total'),
    voiceSeconds: sum(voice, 'total'),
    voiceLocalSeconds: sum(voice, 'local'),
    voiceInternationalSeconds: sum(voice, 'international'),
    smsCount: sum(sms, 'total'),
    smsLocalCount: sum(sms, 'local'),
    smsInternationalCount: sum(sms, 'international'),
  };
  return { totals, dataByRegion: regions(data), complete: Object.values(totals).every(value => value !== null), buckets: { data, voice, sms } };
}

/** The buckets of the three series merged by interval, in the order Telgea gave them. */
export function usageIntervals(buckets: ReturnType<typeof usageTotals>['buckets']): Array<Record<string, string | number | null>> {
  const order: string[] = [];
  const rows = new Map<string, Record<string, string | number | null>>();
  const row = (interval: string) => {
    let entry = rows.get(interval);
    if (!entry) {
      entry = { interval, dataBytes: null, voiceSeconds: null, voiceInternationalSeconds: null, smsCount: null, smsInternationalCount: null };
      rows.set(interval, entry);
      order.push(interval);
    }
    return entry;
  };
  for (const bucket of buckets.data ?? []) row(bucket.interval).dataBytes = finite(bucket.usage.total) ?? null;
  for (const bucket of buckets.voice ?? []) {
    const entry = row(bucket.interval);
    entry.voiceSeconds = finite(bucket.usage.total) ?? null;
    entry.voiceInternationalSeconds = finite(bucket.usage.international) ?? null;
  }
  for (const bucket of buckets.sms ?? []) {
    const entry = row(bucket.interval);
    entry.smsCount = finite(bucket.usage.total) ?? null;
    entry.smsInternationalCount = finite(bucket.usage.international) ?? null;
  }
  return order.map(interval => rows.get(interval)!);
}

// ------------------------------------------------------------ output forms

const amount = z.number().nullable();
const totalsShape = {
  dataBytes: amount.describe('Data in bytes.'),
  voiceSeconds: amount.describe('Calls in seconds, local and international.'),
  voiceLocalSeconds: amount.describe('Calls inside the home market, in seconds.'),
  voiceInternationalSeconds: amount.describe('Calls to or from another country, in seconds.'),
  smsCount: amount.describe('SMS, as a count.'),
  smsLocalCount: amount,
  smsInternationalCount: amount,
};
const period = z.object({ from: z.string().describe('YYYY-MM-DD, inclusive.'), to: z.string().describe('YYYY-MM-DD, inclusive.') }).strict();
const region = z.object({ region: z.string(), bytes: z.number() }).strict();
const numbers = z.record(z.string(), z.number());
const bucket = z.object({ interval: z.string(), usage: numbers }).strict();
const stats = z.object({ highest: bucket.nullable(), lowest: bucket.nullable(), average: numbers.nullable() }).strict();

/** The fixed form of get_usage_analytics. `usage` and `metadata` are Telgea's own buckets, as before. */
export const analyticsOutputShape = {
  period,
  interval: z.enum(['month', 'day']),
  userId: z.string().nullable(),
  msisdn: z.string().nullable(),
  countryIsoCode: z.string().nullable(),
  complete: z.boolean().describe('False when Telgea’s answer lacked a series or a number, so a total is null.'),
  totals: z.object(totalsShape).strict().describe('Sums over the whole window.'),
  dataByRegion: z.array(region).nullable().describe('Data per region over the window, the most first.'),
  intervalCount: z.number().int(),
  intervals: z
    .array(
      z
        .object({
          interval: z.string().describe('YYYY-MM for a month, YYYY-MM-DD for a day.'),
          dataBytes: amount,
          voiceSeconds: amount,
          voiceInternationalSeconds: amount,
          smsCount: amount,
          smsInternationalCount: amount,
        })
        .strict(),
    )
    .describe('One row per interval, in Telgea’s order.'),
  usage: z
    .object({ data: z.array(bucket).nullable(), voice: z.array(bucket).nullable(), sms: z.array(bucket).nullable() })
    .strict()
    .describe('Telgea’s buckets per series; null when Telgea did not give the series.'),
  metadata: z
    .object({ data: stats.nullable(), voice: stats.nullable(), sms: stats.nullable() })
    .strict()
    .describe('Telgea’s highest, lowest and average interval per series; null when not given.'),
};

export const SORT_BY = ['data', 'voice', 'internationalVoice', 'sms'] as const;
export type SortBy = (typeof SORT_BY)[number];

const PLAN_STATUS = z.enum(['INACTIVE', 'PROVISIONING', 'PORTING', 'PORTING_FAILED', 'ACTIVE', 'TERMINATING', 'TERMINATING_WITH_DELETION']);

/** The fixed form of get_usage_by_user. */
export const usageByUserOutputShape = {
  period,
  sortBy: z.enum(SORT_BY),
  complete: z
    .boolean()
    .describe('False when not every subscription was listed or not every person’s usage could be read: then the totals cover only readCount people.'),
  totals: z.object(totalsShape).strict().describe('Sums over every person read, not only the rows shown.'),
  personCount: z.number().int().describe('People with a subscription the lookup found.'),
  readCount: z.number().int().describe('People whose usage was read; the ranking and the totals cover them.'),
  rowCount: z.number().int().describe('Rows in people.'),
  people: z.array(
    z
      .object({
        userId: z.string(),
        name: z.string().nullable(),
        email: z.string().nullable(),
        teamId: z.string().nullable(),
        teamName: z.string().nullable(),
        status: PLAN_STATUS.nullable().describe('Telgea’s subscription status.'),
        dataBytes: amount,
        dataByRegion: z.array(region).nullable(),
        voiceSeconds: amount,
        voiceInternationalSeconds: amount,
        smsCount: amount,
        smsInternationalCount: amount,
      })
      .strict(),
  ),
};

// ---------------------------------------------------------- usage by user

/** At most this many people are read in one call (one analytics request each). */
export const MAX_PEOPLE = 100;
/** At most this many pages of subscriptions (50 each) are listed. */
const MAX_PLAN_PAGES = 4;
const PLAN_PAGE_SIZE = 50;
/** Analytics requests in flight at once. */
const CONCURRENCY = 5;

interface Person {
  userId: string;
  name: string | null;
  email: string | null;
  teamId: string | null;
  teamName: string | null;
  status: z.infer<typeof PLAN_STATUS> | null;
}

function person(entry: Json): Person | undefined {
  if (typeof entry.userId !== 'string' || entry.userId === '') return undefined;
  const name = [text(entry.firstName), text(entry.lastName)].filter(part => part !== null).join(' ');
  const status = PLAN_STATUS.safeParse(entry.status);
  return {
    userId: entry.userId,
    name: name === '' ? null : name,
    email: text(entry.email),
    teamId: text(entry.teamId),
    teamName: text(entry.teamName),
    status: status.success ? status.data : null,
  };
}

function count(answer: Json | undefined): number | undefined {
  return finite(answer?.itemsCount);
}

/** Every subscription, up to MAX_PLAN_PAGES pages; `all` is false when Telgea counts more or a page could not be read. */
async function listPeople(client: TelgeaGatewayClient, teamId: string | undefined): Promise<{ people: Person[]; all: boolean }> {
  const people: Person[] = [];
  const seen = new Set<string>();
  let skipped = false;
  for (let page = 1; page <= MAX_PLAN_PAGES; page += 1) {
    let answer: Json | undefined;
    try {
      answer = asObject(await client.get('/v1/user-plans', { orderBy: 'firstName', orderDirection: 'asc', page, pageSize: PLAN_PAGE_SIZE }));
    } catch (error) {
      // The first page fails the call, and so does a refused key or Telgea's request limit on any page: the usage
      // requests would meet it too. Any other later page that cannot be read leaves the list not whole.
      if (page === 1 || (error instanceof TelgeaAnswerError && [401, 403, 429].includes(error.status))) throw error;
      return { people, all: false };
    }
    const items = answer?.items;
    if (!Array.isArray(items)) {
      if (page === 1) throw new Error('Telgea answered without the list of subscriptions.');
      return { people, all: false };
    }
    for (const item of items) {
      const entry = asObject(item);
      const found = entry ? person(entry) : undefined;
      // A subscription Telgea lists without a user cannot be read: the answer is then not the whole.
      if (!found) skipped = true;
      if (!found || seen.has(found.userId)) continue;
      if (teamId !== undefined && found.teamId !== teamId) continue;
      seen.add(found.userId);
      people.push(found);
    }
    const total = count(answer);
    const read = (page - 1) * PLAN_PAGE_SIZE + items.length;
    if (total !== undefined && read >= total) return { people, all: !skipped };
    // A short page ends the list; when Telgea counts more than were listed, the list is not the whole.
    if (items.length < PLAN_PAGE_SIZE) return { people, all: !skipped && total === undefined };
  }
  return { people, all: false };
}

const SORT_FIELD: Record<SortBy, keyof UsageTotals> = {
  data: 'dataBytes',
  voice: 'voiceSeconds',
  internationalVoice: 'voiceInternationalSeconds',
  sms: 'smsCount',
};

/**
 * Usage per person over a window: the subscriptions, then one analytics
 * request per person (month buckets, at most MAX_PEOPLE people, CONCURRENCY at
 * a time). A person whose usage could not be read is left out of the ranking
 * and makes the answer incomplete; Telgea's request limit (429) stops further
 * requests.
 */
export async function usageByUser(
  client: TelgeaGatewayClient,
  input: { startDate: string; endDate: string; sortBy: SortBy; limit: number; teamId?: string },
): Promise<Json> {
  const listed = await listPeople(client, input.teamId);
  // People with a subscription in service first, so the cap leaves out the ones least likely to have used anything.
  const ordered = [...listed.people].sort((a, b) => Number(a.status === 'INACTIVE') - Number(b.status === 'INACTIVE'));
  const toRead = ordered.slice(0, MAX_PEOPLE);
  let complete = listed.all && ordered.length <= MAX_PEOPLE;
  let stopped = false;
  let refused: TelgeaAnswerError | undefined;
  let firstError: unknown;
  const results: Array<{ person: Person; totals: UsageTotals; dataByRegion: Array<{ region: string; bytes: number }> | null } | undefined> = [];

  let next = 0;
  const worker = async () => {
    while (next < toRead.length && !stopped) {
      const index = next++;
      const who = toRead[index]!;
      try {
        const answer = await client.get('/v1/analytics', {
          startDate: input.startDate,
          endDate: input.endDate,
          interval: 'month',
          userId: who.userId,
        });
        const read = usageTotals(answer);
        if (!read.complete) complete = false;
        results[index] = { person: who, totals: read.totals, dataByRegion: read.dataByRegion };
      } catch (error) {
        // The person is left out. Telgea's request limit, or no answer at all, stops the requests not yet sent.
        complete = false;
        firstError ??= error;
        if (!(error instanceof TelgeaAnswerError) || error.status === 429) stopped = true;
        // A key Telgea refuses, or one without access to usage, fails for everyone: stop, and fail the call with it.
        if (error instanceof TelgeaAnswerError && (error.status === 401 || error.status === 403)) {
          stopped = true;
          refused ??= error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toRead.length) }, worker));
  if (refused) throw refused;
  if (stopped) complete = false;

  const read = results.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  // Nobody could be read: zero would look like no usage, so the call fails with the first error.
  if (firstError !== undefined && read.length === 0) throw firstError;
  const totals = {} as UsageTotals;
  for (const field of Object.keys(totalsShape) as Array<keyof UsageTotals>) {
    // Null when any person read lacks the number, since the sum would not be the whole.
    totals[field] = read.reduce<number | null>((total, entry) => (total === null || entry.totals[field] === null ? null : total + entry.totals[field]!), 0);
  }
  const field = SORT_FIELD[input.sortBy];
  const ranked = [...read].sort(
    (a, b) => (b.totals[field] ?? -1) - (a.totals[field] ?? -1) || (a.person.name ?? '').localeCompare(b.person.name ?? ''),
  );
  const people = ranked.slice(0, input.limit).map(entry => ({
    ...entry.person,
    dataBytes: entry.totals.dataBytes,
    dataByRegion: entry.dataByRegion,
    voiceSeconds: entry.totals.voiceSeconds,
    voiceInternationalSeconds: entry.totals.voiceInternationalSeconds,
    smsCount: entry.totals.smsCount,
    smsInternationalCount: entry.totals.smsInternationalCount,
  }));
  return {
    period: { from: input.startDate, to: input.endDate },
    sortBy: input.sortBy,
    complete,
    totals,
    personCount: listed.people.length,
    readCount: read.length,
    rowCount: people.length,
    people,
  };
}
