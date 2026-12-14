import { z } from 'zod/v4';
import { TelgeaAnswerError } from '../errors.js';
import type { GatewayQueryValue, TelgeaGatewayClient } from './gateway-client.js';
import {
  analyticsOutputShape,
  MAX_PEOPLE,
  SORT_BY,
  usageByUser,
  usageByUserOutputShape,
  usageIntervals,
  usageTotals,
  type SortBy,
} from './usage-summary.js';

/**
 * The tools of the embedded gateway (src/gateway.ts): narrow inputs, and
 * every answer projected onto an allowlist of fields before it leaves. A
 * field that is not named here is never passed on, so the SIM of a line
 * (ICCID, eSIM activation code, PIN and PUK), previous SIMs, and anything
 * Telgea adds later never reach the host.
 *
 * Left out on purpose: SIM credentials, number port-ins, raw usage records
 * (who was called or texted, when), live network data of a line (IMEI,
 * serving network), SIM swaps, deleting users, and creating or changing users
 * and teams. The three settings (a cost threshold, a data restriction and a
 * line suspension) can each be undone with the same tool. One tool deletes:
 * remove_cost_threshold, marked destructive, removes one spending cap after
 * reading that it is there, and reads again after.
 *
 * Ordering and ending: order_user_plan and order_line buy a subscription or
 * another number under the organisation's existing Telgea contract; the only
 * inputs are the user and the market, so no price, billing entity, payment
 * method or recipient can be chosen. terminate_user_plan and terminate_line,
 * marked destructive, end a subscription or one line on a date: each reads
 * what is there first and refuses what is not in service or already ending,
 * returns it as `before`, and reads again after, saying `scheduled` only when
 * Telgea shows the end date. A termination cannot be undone through Telgea's
 * API, and the user is never deleted with it.
 *
 * The MCP server's own tools (src/tools/telgea.ts) are unchanged.
 */

export type GatewayUpstreamMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface GatewayUpstream {
  readonly method: GatewayUpstreamMethod;
  readonly path: string;
}

export interface GatewayTool {
  /** Without the `telgea_` prefix. */
  name: string;
  title: string;
  description: string;
  riskLevel: 'read' | 'write' | 'destructive';
  /** The first line of a successful result's text. */
  summary: string;
  upstream: readonly GatewayUpstream[];
  broad?: boolean;
  input: z.ZodRawShape;
  /**
   * The fixed form of a successful answer (MCP outputSchema), when the tool has one. It is listed in the catalog, and
   * an answer that does not fit it goes on as text only, without structuredContent (src/gateway.ts).
   */
  output?: z.ZodRawShape;
  run(client: TelgeaGatewayClient, input: Record<string, unknown>, offered: readonly GatewayTool[]): Promise<unknown>;
}

const get = (path: string): GatewayUpstream => ({ method: 'GET', path });

// ---------------------------------------------------------------- inputs

const uuid = z.guid();
const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');
const country = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, 'a country code such as DK')
  .transform(value => value.toUpperCase());
const msisdn = z
  .string()
  .trim()
  .regex(/^\+\d{6,15}$/, 'a phone number in E.164 form, e.g. +4512345678');
const market = country.describe(
  'The market of the number, e.g. DK: one the organisation’s Telgea contract covers. The plan and its price follow from the contract.',
);
const terminationDate = isoDate.describe('The date the line stops, YYYY-MM-DD: today or later.');
const usageType = z.enum(['DATA', 'VOICE', 'SMS', 'MMS']).describe('VOICE means international calling.');
const lineState = z.enum([
  'PENDING',
  'PORTING',
  'PORTING_FAILED',
  'PROVISIONING',
  'READY',
  'REPLACING',
  'CHANGING',
  'SUSPENDING',
  'SUSPENDED',
  'RESTORING',
  'RECONFIGURING',
  'DEACTIVATING',
  'DEACTIVATED',
  'PORTING_DISCARDED',
  'PORTING_OUT',
  'PORTED_OUT',
]);
const page = (max: number) => ({
  page: z.number().int().min(1).max(10_000).optional().describe('Page to return, starting at 1.'),
  pageSize: z.number().int().min(1).max(max).optional().describe(`Items per page, at most ${max}.`),
});

// ----------------------------------------------------------- projections

type Json = Record<string, unknown>;
type Projection = Record<string, (value: unknown) => unknown>;

function asObject(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

/** A string, number, boolean or null as it is; anything else is dropped. */
function plain(value: unknown): unknown {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value) ? value : undefined;
}

/** An object of numbers only (a usage bucket keyed by region or by local/international). */
function numbers(value: unknown): unknown {
  const object = asObject(value);
  if (!object) return undefined;
  return Object.fromEntries(Object.entries(object).filter(([, entry]) => typeof entry === 'number'));
}

/** Only the named fields of `source`, each through its projection; fields that come out undefined are left out. */
function pick(source: unknown, projection: Projection): Json {
  const object = asObject(source) ?? {};
  const out: Json = {};
  for (const [field, project] of Object.entries(projection)) {
    if (!Object.hasOwn(object, field)) continue;
    const value = project(object[field]);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

const listOf =
  (projection: Projection) =>
  (value: unknown): unknown =>
    Array.isArray(value) ? value.map(entry => pick(entry, projection)) : undefined;

const objectOf =
  (projection: Projection) =>
  (value: unknown): unknown =>
    value === null ? null : asObject(value) ? pick(value, projection) : undefined;

/** A page of a numbered list. */
function paged(projection: Projection): Projection {
  return { page: plain, pageSize: plain, itemsCount: plain, items: listOf(projection) };
}

const USER: Projection = {
  id: plain,
  email: plain,
  firstName: plain,
  lastName: plain,
  teamId: plain,
  employeeId: plain,
  costCode: plain,
};
const TEAM: Projection = { id: plain, name: plain, emoji: plain, costCode: plain, memberCount: plain, isDefault: plain };
const PLAN_ROW: Projection = {
  id: plain,
  userId: plain,
  firstName: plain,
  lastName: plain,
  email: plain,
  status: plain,
  localPhoneNumber: plain,
  localNumberCount: plain,
  teamId: plain,
  teamName: plain,
};
/** A line as a plan holds it: never its SIM. */
const PLAN_LINE: Projection = { id: plain, type: plain, countryCode: plain, phoneNumber: plain, state: plain };
const PLAN: Projection = {
  userId: plain,
  email: plain,
  firstName: plain,
  lastName: plain,
  status: plain,
  teamId: plain,
  terminationScheduledAt: plain,
  localNumberCount: plain,
  localNumber: objectOf(PLAN_LINE),
  localNumbers: listOf(PLAN_LINE),
  travelNumber: objectOf(PLAN_LINE),
};
const LINE_ROW: Projection = {
  id: plain,
  type: plain,
  countryCode: plain,
  phoneNumber: plain,
  state: plain,
  userId: plain,
  createdAt: plain,
};
const LINE: Projection = {
  ...LINE_ROW,
  stateUpdatedAt: plain,
  activatedAt: plain,
  terminationScheduledAt: plain,
};
/** A line as `before` gives it when a subscription ends: when it was created and went into service. */
const BEFORE_LINE: Projection = { ...LINE_ROW, activatedAt: plain };
/** A list of ids (strings only). */
function ids(value: unknown): unknown {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : undefined;
}
const BUCKET: Projection = { interval: plain, usage: numbers };
const STATS: Projection = { highest: objectOf(BUCKET), lowest: objectOf(BUCKET), average: numbers };
const ANALYTICS: Projection = {
  usage: objectOf({ data: listOf(BUCKET), voice: listOf(BUCKET), sms: listOf(BUCKET) }),
  metadata: objectOf({ data: objectOf(STATS), voice: objectOf(STATS), sms: objectOf(STATS) }),
};
const POOL: Projection = {
  poolId: plain,
  regionId: plain,
  regionName: plain,
  totalAmountGB: plain,
  consumedGB: plain,
  remainingGB: plain,
  expirationDate: plain,
  hasActiveRestrictions: plain,
};
const POOL_MEMBER: Projection = {
  userId: plain,
  msisdn: plain,
  numberType: plain,
  firstName: plain,
  lastName: plain,
  activationDate: plain,
  terminationDate: plain,
  usageBytes: plain,
};
const RATE: Projection = { country: plain, ratePerUnit: plain, unit: plain, currency: plain, validFrom: plain };
const THRESHOLD: Projection = {
  id: plain,
  usageType: plain,
  scope: plain,
  teamId: plain,
  userId: plain,
  maxAmount: plain,
  currency: plain,
  period: plain,
  validFrom: plain,
  validTo: plain,
};

// --------------------------------------------------------------- helpers

/** A path segment from a validated uuid or enum: encoded, and nothing that could change the path. */
function segment(value: unknown): string {
  const text = String(value ?? '');
  if (!/^[A-Za-z0-9-]{1,64}$/.test(text)) throw new Error('Invalid id.');
  return encodeURIComponent(text);
}

function query(input: Record<string, unknown>, fields: readonly string[]): Record<string, GatewayQueryValue> {
  const out: Record<string, GatewayQueryValue> = {};
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[field] = value;
  }
  return out;
}

function assertWindow(startDate: string, endDate: string): void {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new Error('startDate and endDate must be valid dates.');
  if (end < start) throw new Error('endDate is before startDate.');
  if ((end - start) / 86_400_000 + 1 > 366) throw new Error('The window may span at most 366 days.');
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word.length >= 2);
}

// ----------------------------------------------------------------- tools

export const GATEWAY_TOOLS: readonly GatewayTool[] = [
  {
    name: 'search_capabilities',
    title: 'Search Telgea capabilities',
    description: 'Find the Telgea tools this connection offers. Does not call Telgea.',
    riskLevel: 'read',
    summary: 'Telgea capabilities.',
    upstream: [],
    input: {
      query: z.string().trim().max(500).default(''),
      limit: z.number().int().min(1).max(50).default(20),
    },
    async run(_client, input, offered) {
      const asked = words(String(input.query ?? ''));
      const scored = offered.map((tool, order) => {
        const own = words(`${tool.name} ${tool.title} ${tool.description}`);
        const score = asked.filter(word => own.some(o => o === word || (o.length >= 4 && word.startsWith(o)))).length;
        return { tool, order, score };
      });
      const hits = asked.length === 0 ? scored : scored.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
      return {
        query: input.query,
        tools: hits.slice(0, Number(input.limit)).map(({ tool }) => ({
          name: `telgea_${tool.name}`,
          title: tool.title,
          description: tool.description,
          riskLevel: tool.riskLevel,
        })),
      };
    },
  },
  {
    name: 'check_connection',
    title: 'Check Telgea connection',
    description: 'Verify that Telgea accepts the API key, and show how many teams the organisation has.',
    riskLevel: 'read',
    summary: 'Telgea connection checked.',
    upstream: [get('/v1/teams')],
    input: {},
    async run(client) {
      const teams = asObject(await client.get('/v1/teams', { page: 1, pageSize: 1 }));
      return { connected: true, teamCount: plain(teams?.itemsCount) ?? null };
    },
  },
  {
    name: 'list_users',
    title: 'List Telgea users',
    description:
      'List the organisation’s users (employees): name, email, team, employee id and cost code. Filter by exact email or employee id.',
    riskLevel: 'read',
    summary: 'Telgea users.',
    upstream: [get('/v1/users')],
    input: {
      email: z.email().optional().describe('Exact email.'),
      employeeId: z.string().trim().min(1).max(100).optional().describe('Exact employee id.'),
      ...page(50),
    },
    async run(client, input) {
      return pick(await client.get('/v1/users', query(input, ['email', 'employeeId', 'page', 'pageSize'])), paged(USER));
    },
  },
  {
    name: 'list_teams',
    title: 'List Telgea teams',
    description: 'List teams with member counts and cost codes.',
    riskLevel: 'read',
    summary: 'Telgea teams.',
    upstream: [get('/v1/teams')],
    input: { ...page(50) },
    async run(client, input) {
      return pick(await client.get('/v1/teams', query(input, ['page', 'pageSize'])), paged(TEAM));
    },
  },
  {
    name: 'list_user_plans',
    title: 'List Telgea subscriptions',
    description: 'List subscriptions (user plans): the person, status (ACTIVE, PROVISIONING, PORTING, TERMINATING, ...), local number and team.',
    riskLevel: 'read',
    summary: 'Telgea subscriptions.',
    upstream: [get('/v1/user-plans')],
    input: {
      orderBy: z.enum(['firstName', 'localPhoneNumber', 'status', 'teamName']).optional(),
      orderDirection: z.enum(['asc', 'desc']).optional(),
      ...page(50),
    },
    async run(client, input) {
      return pick(
        await client.get('/v1/user-plans', query(input, ['orderBy', 'orderDirection', 'page', 'pageSize'])),
        paged(PLAN_ROW),
      );
    },
  },
  {
    name: 'get_user_plan',
    title: 'Get Telgea subscription',
    description:
      'One person’s subscription, by userId, or found by email or phone number (exactly one): status, team, scheduled termination and the lines (number, type and state). SIM data is never returned.',
    riskLevel: 'read',
    summary: 'Telgea subscription.',
    upstream: [get('/v1/user-plans/{userId}'), get('/v1/user-plans/search')],
    input: { userId: uuid.optional(), email: z.email().optional(), msisdn: msisdn.optional() },
    async run(client, input) {
      const given = [input.userId, input.email, input.msisdn].filter(value => value !== undefined).length;
      if (given !== 1) throw new Error('Give exactly one of userId, email or msisdn.');
      const plan =
        input.userId !== undefined
          ? await client.get(`/v1/user-plans/${segment(input.userId)}`)
          : await client.get('/v1/user-plans/search', query(input, ['email', 'msisdn']));
      return pick(plan, PLAN);
    },
  },
  {
    name: 'list_lines',
    title: 'List Telgea lines',
    description: 'List lines (phone numbers): type local or travel, state and holder. Filter by number, user, type or state. SIM data is never returned.',
    riskLevel: 'read',
    summary: 'Telgea lines.',
    upstream: [get('/v1/numbers')],
    input: {
      msisdn: msisdn.optional(),
      userId: uuid.optional().describe('Only this user’s lines.'),
      type: z.enum(['local', 'travel']).optional(),
      state: lineState.optional(),
      orderBy: z.enum(['createdAt', 'phoneNumber', 'type']).optional(),
      orderDirection: z.enum(['asc', 'desc']).optional(),
      ...page(100),
    },
    async run(client, input) {
      return pick(
        await client.get(
          '/v1/numbers',
          query(input, ['msisdn', 'userId', 'type', 'state', 'orderBy', 'orderDirection', 'page', 'pageSize']),
        ),
        paged(LINE_ROW),
      );
    },
  },
  {
    name: 'get_line',
    title: 'Get Telgea line',
    description: 'One line: number, type, state, holder and when it was activated or is scheduled to end. SIM data is never returned.',
    riskLevel: 'read',
    summary: 'Telgea line.',
    upstream: [get('/v1/numbers/{numberId}')],
    input: { numberId: uuid },
    async run(client, input) {
      return pick(await client.get(`/v1/numbers/${segment(input.numberId)}`), LINE);
    },
  },
  {
    name: 'get_usage_analytics',
    title: 'Get Telgea usage',
    description:
      'Usage summed per day or month: data in bytes per region, calls in seconds and SMS as a count, local and international, with highest, lowest and average, and totals over the whole window. For the organisation, one user or one number. Never single calls or messages. To rank people by usage, use get_usage_by_user.',
    riskLevel: 'read',
    summary: 'Telgea usage.',
    upstream: [get('/v1/analytics')],
    output: analyticsOutputShape,
    input: {
      startDate: isoDate,
      endDate: isoDate,
      interval: z.enum(['month', 'day']),
      userId: uuid.optional(),
      msisdn: msisdn.optional(),
      countryIsoCode: country.optional().describe('Only usage served in this country.'),
      orderBy: z.enum(['asc', 'desc']).optional(),
    },
    async run(client, input) {
      assertWindow(String(input.startDate), String(input.endDate));
      const answer = await client.get(
        '/v1/analytics',
        query(input, ['startDate', 'endDate', 'interval', 'userId', 'msisdn', 'countryIsoCode', 'orderBy']),
      );
      const read = usageTotals(answer);
      const intervals = usageIntervals(read.buckets);
      return {
        period: { from: input.startDate, to: input.endDate },
        interval: input.interval,
        userId: input.userId ?? null,
        msisdn: input.msisdn ?? null,
        countryIsoCode: input.countryIsoCode ?? null,
        complete: read.complete,
        totals: read.totals,
        dataByRegion: read.dataByRegion,
        intervalCount: intervals.length,
        intervals,
        ...pick(answer, ANALYTICS),
      };
    },
  },
  {
    name: 'get_usage_by_user',
    title: 'Rank Telgea usage by person',
    description: `Who used the most in a period: every person with a subscription, ranked by data (default), calls, international calls or SMS, with each one's data per region, calls and SMS, and totals over everyone read. Every measure is in every row, so sortBy only sets the order: do not call again to sort differently. Reads the subscriptions, then Telgea's monthly usage totals once per person (at most ${MAX_PEOPLE} people per call, one request each, against the key's daily limit of 1000); complete is false when not everyone could be read. Never single calls or messages, and no prices: Telgea's API has no subscription price.`,
    riskLevel: 'read',
    summary: 'Telgea usage per person.',
    upstream: [get('/v1/user-plans'), get('/v1/analytics')],
    output: usageByUserOutputShape,
    input: {
      startDate: isoDate,
      endDate: isoDate,
      sortBy: z.enum(SORT_BY).default('data').describe('What to rank by. Every measure is returned either way.'),
      limit: z.number().int().min(1).max(MAX_PEOPLE).default(10).describe('Rows to return, the highest first; the totals cover everyone read.'),
      teamId: uuid.optional().describe('Only the people of this team.'),
    },
    async run(client, input) {
      assertWindow(String(input.startDate), String(input.endDate));
      return usageByUser(client, {
        startDate: String(input.startDate),
        endDate: String(input.endDate),
        sortBy: input.sortBy as SortBy,
        limit: Number(input.limit),
        ...(typeof input.teamId === 'string' ? { teamId: input.teamId } : {}),
      });
    },
  },
  {
    name: 'list_data_pools',
    title: 'List Telgea data pools',
    description: 'Shared data pools: region, total, used and remaining GB, expiry, and whether restrictions are active.',
    riskLevel: 'read',
    summary: 'Telgea data pools.',
    upstream: [get('/v1/data-pools')],
    input: {},
    async run(client) {
      return pick(await client.get('/v1/data-pools'), { pools: listOf(POOL) });
    },
  },
  {
    name: 'list_data_pool_members',
    title: 'List Telgea data pool members',
    description: 'The members of one data pool, with each one’s number and data use.',
    riskLevel: 'read',
    summary: 'Telgea data pool members.',
    upstream: [get('/v1/data-pools/{poolId}/members')],
    input: { poolId: uuid },
    async run(client, input) {
      return pick(await client.get(`/v1/data-pools/${segment(input.poolId)}/members`), {
        poolId: plain,
        members: listOf(POOL_MEMBER),
      });
    },
  },
  {
    name: 'list_rates',
    title: 'List Telgea rates',
    description: 'Pay-as-you-go prices for a home market: international calls, SMS or MMS, or roaming data, per country.',
    riskLevel: 'read',
    summary: 'Telgea rates.',
    upstream: [get('/v1/rates')],
    input: {
      market: country.describe('Home market, e.g. DK.'),
      type: z.enum(['INTL_VOICE', 'INTL_SMS', 'INTL_MMS', 'ROAMING_DATA']),
      servingCountry: country.optional().describe('Where the person is, when roaming.'),
      direction: z.enum(['outbound', 'inbound']).optional(),
      asOfDate: isoDate.optional(),
      ...page(250),
    },
    async run(client, input) {
      return pick(
        await client.get(
          '/v1/rates',
          query(input, ['market', 'type', 'servingCountry', 'direction', 'asOfDate', 'page', 'pageSize']),
        ),
        {
          page: plain,
          pageSize: plain,
          itemsCount: plain,
          market: plain,
          servingCountry: plain,
          direction: plain,
          asOfDate: plain,
          items: listOf(RATE),
        },
      );
    },
  },
  {
    name: 'list_cost_thresholds',
    title: 'List Telgea cost thresholds',
    description: 'Monthly spending caps for the organisation, a team (teamId) or a user (userId).',
    riskLevel: 'read',
    summary: 'Telgea cost thresholds.',
    upstream: [get('/v1/cost-thresholds')],
    input: { usageType: usageType.optional(), teamId: uuid.optional(), userId: uuid.optional() },
    async run(client, input) {
      if (input.teamId !== undefined && input.userId !== undefined) throw new Error('Give teamId or userId, not both.');
      return pick(await client.get('/v1/cost-thresholds', query(input, ['usageType', 'teamId', 'userId'])), {
        thresholds: listOf(THRESHOLD),
        currency: plain,
      });
    },
  },
  {
    name: 'get_user_cost_threshold',
    title: 'Get Telgea cost threshold of a user',
    description: 'The cap that applies to one user for one kind of usage, what the user has spent this period, and whether usage is paused.',
    riskLevel: 'read',
    summary: 'Telgea cost threshold of a user.',
    upstream: [get('/v1/users/{userId}/cost-thresholds/{usageType}')],
    input: { userId: uuid, usageType },
    async run(client, input) {
      return pick(await client.get(`/v1/users/${segment(input.userId)}/cost-thresholds/${segment(input.usageType)}`), {
        threshold: objectOf(THRESHOLD),
        spend: objectOf({ amount: plain, currency: plain, periodStart: plain }),
        pausedUntil: plain,
      });
    },
  },
  {
    name: 'set_cost_threshold',
    title: 'Set Telgea cost threshold',
    description:
      'Set a monthly spending cap for the organisation, a team (teamId) or a user (userId); reaching it pauses that usage. Telgea currently enforces VOICE (international calls). Set it again to change it.',
    riskLevel: 'write',
    summary: 'Telgea cost threshold set.',
    upstream: [{ method: 'PUT', path: '/v1/cost-thresholds' }],
    input: {
      usageType,
      teamId: uuid.optional(),
      userId: uuid.optional(),
      maxAmount: z.number().min(0).max(1_000_000).describe('Monthly cap in the organisation’s currency.'),
    },
    async run(client, input) {
      if (input.teamId !== undefined && input.userId !== undefined) throw new Error('Give teamId or userId, not both.');
      const body = query(input, ['usageType', 'teamId', 'userId', 'maxAmount']);
      return pick(await client.send('PUT', '/v1/cost-thresholds', body), {
        threshold: objectOf(THRESHOLD),
        appliesFromNextMonth: plain,
        releasedNumberCount: plain,
      });
    },
  },
  {
    name: 'remove_cost_threshold',
    title: 'Remove Telgea cost threshold',
    description:
      'Remove the monthly spending cap of one kind of usage for the organisation, a team (teamId) or a user (userId); usage it paused is released, and that usage is then not capped. Reads the caps first and refuses when that exact cap is not there, and reads again after: removed is true only when the cap is gone, otherwise "unknown". The answer gives the removed cap in before (amount, currency, usage type and scope), so set_cost_threshold can set it again, and lists in alsoGone any other cap of the same usage type that disappeared with it. A cap is a setting with no history of its own.',
    riskLevel: 'destructive',
    summary: 'Telgea cost threshold removal: see removed for the outcome.',
    upstream: [get('/v1/cost-thresholds'), { method: 'DELETE', path: '/v1/cost-thresholds' }],
    input: { usageType, teamId: uuid.optional(), userId: uuid.optional() },
    async run(client, input) {
      if (input.teamId !== undefined && input.userId !== undefined) throw new Error('Give teamId or userId, not both.');
      const scope = query(input, ['usageType', 'teamId', 'userId']);
      const found = await matchingThreshold(client, input);
      if (!found.entry) throw new Error('Refused: there is no such cost threshold to remove. Nothing was removed.');
      // Every cap of the usage type, before and after: a removal must not take others with it unnoticed.
      const othersBefore = await capsOfType(client, input.usageType);
      await client.remove('/v1/cost-thresholds', scope);
      const before = { ...pick(found.entry, THRESHOLD), ...(found.currency !== undefined && found.entry.currency === undefined ? { currency: found.currency } : {}) };
      let after: Json | undefined | null;
      let alsoGone: Json[] | undefined;
      try {
        after = (await matchingThreshold(client, input)).entry;
        const othersAfter = await capsOfType(client, input.usageType);
        const key = (entry: Json) => JSON.stringify([entry.id ?? null, entry.teamId ?? null, entry.userId ?? null]);
        const left = new Set(othersAfter.map(key));
        alsoGone = othersBefore.filter(entry => key(entry) !== key(found.entry!) && !left.has(key(entry))).map(entry => pick(entry, THRESHOLD));
      } catch {
        after = null;
      }
      const extra = alsoGone && alsoGone.length > 0 ? { alsoGone } : {};
      if (after === undefined) return { removed: true, ...scope, before, ...extra };
      return {
        removed: 'unknown',
        ...scope,
        before,
        ...extra,
        note: 'Telgea did not show the cap as gone after the removal. Look it up with list_cost_thresholds before trying again.',
      };
    },
  },
  {
    name: 'set_data_restriction',
    title: 'Restrict or restore Telgea data',
    description:
      'Turn mobile data off (restrict) or back on (restore) for one line (numberId) or every line of a user (userId). Calls and SMS keep working.',
    riskLevel: 'write',
    summary: 'Telgea data restriction changed.',
    upstream: [
      { method: 'POST', path: '/v1/numbers/{numberId}/data-restriction' },
      { method: 'DELETE', path: '/v1/numbers/{numberId}/data-restriction' },
      { method: 'POST', path: '/v1/user-plans/{userId}/data-restriction' },
      { method: 'DELETE', path: '/v1/user-plans/{userId}/data-restriction' },
    ],
    input: { numberId: uuid.optional(), userId: uuid.optional(), action: z.enum(['restrict', 'restore']) },
    async run(client, input) {
      if ((input.numberId === undefined) === (input.userId === undefined)) {
        throw new Error('Give exactly one of numberId or userId.');
      }
      const path =
        input.numberId !== undefined
          ? `/v1/numbers/${segment(input.numberId)}/data-restriction`
          : `/v1/user-plans/${segment(input.userId)}/data-restriction`;
      const result = input.action === 'restrict' ? await client.send('POST', path, {}) : await client.send('DELETE', path);
      return { action: input.action, ...pick(result, { effectiveAt: plain }), ...countOf(result) };
    },
  },
  {
    name: 'set_line_suspension',
    title: 'Suspend or restore Telgea line',
    description:
      'Suspend one line (no calls, SMS or data, for example for a lost phone) or restore a suspended line. The number and the SIM are kept.',
    riskLevel: 'write',
    summary: 'Telgea line suspension changed.',
    upstream: [
      { method: 'POST', path: '/v1/numbers/{numberId}/suspension' },
      { method: 'DELETE', path: '/v1/numbers/{numberId}/suspension' },
    ],
    input: { numberId: uuid, action: z.enum(['suspend', 'restore']) },
    async run(client, input) {
      const path = `/v1/numbers/${segment(input.numberId)}/suspension`;
      if (input.action === 'suspend') await client.send('POST', path);
      else await client.send('DELETE', path);
      return { numberId: input.numberId, action: input.action, accepted: true };
    },
  },
  {
    name: 'order_user_plan',
    title: 'Order Telgea subscription',
    description:
      'Order a subscription (user plan) for an existing user who has none: a local number in the given market on an eSIM, billed under the organisation’s existing Telgea contract at the price that contract sets. Only the user and the market can be given: no price, billing entity, payment method or recipient. Refuses, and sends nothing, when the user already has a subscription (use order_line for another number). Reads the subscription back after the order and returns Telgea’s status (PROVISIONING while the eSIM is set up, then ACTIVE), or "unknown" when the read fails. The eSIM activation code is never returned; Telgea sends the user installation instructions where the organisation has that turned on.',
    riskLevel: 'write',
    summary: 'Telgea subscription ordered: see status for where it is.',
    upstream: [get('/v1/user-plans/{userId}'), { method: 'POST', path: '/v1/user-plans' }],
    input: { userId: uuid, countryCode: market },
    async run(client, input) {
      const path = `/v1/user-plans/${segment(input.userId)}`;
      let existing: Json | undefined;
      try {
        existing = asObject(await client.get(path)) ?? {};
      } catch (error) {
        // Telgea answers 404 for a user it has no plan for; anything else stops the order.
        if (!(error instanceof TelgeaAnswerError && error.status === 404)) throw error;
      }
      if (existing && typeof existing.status !== 'string') {
        throw new Error('Refused: Telgea’s answer did not show whether this user has a subscription. Nothing was sent.');
      }
      if (existing && (existing.status !== 'INACTIVE' || numberCount(existing) !== 0)) {
        throw new Error(
          `Refused: this user already has a subscription (status ${shownStatus(existing.status)}). Use order_line to add another number. Nothing was sent.`,
        );
      }
      const answer = await client.send('POST', '/v1/user-plans', { userId: input.userId, countryCode: input.countryCode });
      const accepted = pick(answer, { status: plain, localNumberId: plain });
      const ordered = { ordered: true, userId: input.userId, countryCode: input.countryCode, acceptedStatus: accepted.status, localNumberId: accepted.localNumberId };
      const after = await readAfter(() => client.get(path));
      if (!after || typeof after.status !== 'string') {
        return { ...ordered, status: 'unknown', note: ORDER_UNKNOWN };
      }
      return { ...ordered, ...pick(after, { status: plain, localNumber: objectOf(PLAN_LINE) }) };
    },
  },
  {
    name: 'order_line',
    title: 'Order another Telgea number',
    description:
      'Order another local number, on its own eSIM, for a user whose subscription is active, billed at its own local rate under the organisation’s existing Telgea contract. Only the user and the market can be given: no price, billing entity, payment method or recipient. The organisation must have several numbers per person enabled, or Telgea refuses it. Refuses, and sends nothing, when the user’s subscription is not active or is scheduled to end, or when the user already has a number still being set up (PENDING, PROVISIONING or no state yet), so a retry after a lost answer cannot buy a second number: wait until the first is ready. Reads the new line back and returns its state (PROVISIONING, then READY), or "unknown".',
    riskLevel: 'write',
    summary: 'Telgea number ordered: see state for where it is.',
    upstream: [get('/v1/user-plans/{userId}'), get('/v1/numbers'), { method: 'POST', path: '/v1/numbers' }, get('/v1/numbers/{numberId}')],
    input: { userId: uuid, countryCode: market },
    async run(client, input) {
      const plan = asObject(await client.get(`/v1/user-plans/${segment(input.userId)}`)) ?? {};
      if (plan.status !== 'ACTIVE') {
        throw new Error(
          `Refused: the user has no active subscription (status ${shownStatus(plan.status)}); order one with order_user_plan. Nothing was sent.`,
        );
      }
      if (plan.terminationScheduledAt !== null) {
        throw new Error(`Refused: the user’s subscription is scheduled to end (${shownDate(plan.terminationScheduledAt)}). Nothing was sent.`);
      }
      // A line still being set up (a just-ordered line has no state yet) means an earlier order may be under way: a
      // retry after a lost answer would buy a second number, so nothing is sent until the first is ready.
      const held = asObject(await client.get('/v1/numbers', { userId: String(input.userId), pageSize: 100 }))?.items;
      if (!Array.isArray(held)) throw new Error('Telgea answered without the list of the user’s lines, so nothing was sent.');
      const settingUp = held.map(asObject).find(line => line !== undefined && (line.state === null || line.state === undefined || SETTING_UP.has(String(line.state))));
      if (settingUp) {
        throw new Error(
          `Refused: the user already has a number being set up (state ${shownStatus(settingUp.state)}). Wait until it is ready, then order again if another is still needed. Nothing was sent.`,
        );
      }
      const answer = asObject(
        await client.send('POST', '/v1/numbers', { userId: input.userId, countryCode: input.countryCode, additionalNumber: true }),
      );
      const numberId = typeof answer?.numberId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(answer.numberId) ? answer.numberId : undefined;
      const ordered = { ordered: true, userId: input.userId, countryCode: input.countryCode, numberId, acceptedState: plain(answer?.state) };
      const after = numberId === undefined ? undefined : await readAfter(() => client.get(`/v1/numbers/${segment(numberId)}`));
      if (!after) return { ...ordered, state: 'unknown', note: ORDER_UNKNOWN };
      return { ...ordered, state: plain(after.state) ?? null, line: pick(after, LINE) };
    },
  },
  {
    name: 'terminate_user_plan',
    title: 'End Telgea subscription',
    description:
      'End a user’s whole subscription on a date (today or later): every number the user holds, and the travel line with them. Telgea suspends the lines on that date and switches them off at the network 14 days later; billing is not prorated and runs to activeUntil, the end of the period already paid for. This cannot be undone through this connection or Telgea’s API. The user is not deleted. Reads the subscription and its lines first and refuses, sending nothing, when it is not ACTIVE or is already scheduled to end; returns what was there in before (status, team, and each line’s number, type, state and start date). Reads again after: termination is "scheduled" with scheduledEnd only when Telgea shows the end date, otherwise "unknown".',
    riskLevel: 'destructive',
    summary: 'Telgea subscription termination: see termination for the outcome.',
    upstream: [get('/v1/user-plans/{userId}'), get('/v1/numbers'), { method: 'POST', path: '/v1/user-plans/{userId}/termination' }],
    input: { userId: uuid, terminationDate },
    async run(client, input) {
      assertNotPast(String(input.terminationDate));
      const path = `/v1/user-plans/${segment(input.userId)}`;
      const plan = asObject(await client.get(path)) ?? {};
      if (plan.status !== 'ACTIVE') {
        throw new Error(`Refused: the subscription is not active (status ${shownStatus(plan.status)}), so there is nothing to end. Nothing was sent.`);
      }
      if (plan.terminationScheduledAt !== null) {
        throw new Error(`Refused: the subscription is already scheduled to end (${shownDate(plan.terminationScheduledAt)}). Nothing was sent.`);
      }
      const listed = asObject(await client.get('/v1/numbers', { userId: String(input.userId), pageSize: 100 }));
      const lines = listed?.items;
      if (!Array.isArray(lines)) throw new Error('Telgea answered without the list of the user’s lines, so nothing was sent.');
      const total = listed?.itemsCount;
      const before = {
        ...pick(plan, { userId: plain, status: plain, teamId: plain, localNumberCount: plain, terminationScheduledAt: plain }),
        lines: lines.map(line => pick(line, BEFORE_LINE)),
        // The first 100 lines only: Telgea counts more.
        ...(typeof total === 'number' && total > lines.length ? { linesTruncated: true, lineCount: total } : {}),
      };
      const answer = await client.send('POST', `${path}/termination`, { terminationDate: input.terminationDate });
      const told = pick(answer, { activeUntil: plain, numberIds: ids });
      const after = await readAfter(() => client.get(path));
      const scheduledEnd = after?.terminationScheduledAt;
      const common = { userId: input.userId, terminationDate: input.terminationDate, activeUntil: told.activeUntil, endingNumberIds: told.numberIds };
      if (typeof scheduledEnd === 'string' && scheduledEnd !== '') {
        return { termination: 'scheduled', ...common, scheduledEnd, status: plain(after!.status), before };
      }
      return { termination: 'unknown', ...common, before, note: TERMINATION_UNKNOWN };
    },
  },
  {
    name: 'terminate_line',
    title: 'End Telgea line',
    description:
      'End one line (number) on a date (today or later), leaving the user’s other numbers live; a travel eSIM raised against this line’s plan can end with it, and is then listed in alsoEndingNumberIds. Telgea suspends the line on that date and switches it off at the network 14 days later; billing is not prorated and runs to activeUntil. This cannot be undone through this connection or Telgea’s API. The user is not deleted. Reads the line first and refuses, sending nothing, when it is not READY or SUSPENDED or is already scheduled to end; returns what was there in before (number, type, state, holder and start date). Reads again after: termination is "scheduled" with scheduledEnd only when Telgea shows the end date, otherwise "unknown".',
    riskLevel: 'destructive',
    summary: 'Telgea line termination: see termination for the outcome.',
    upstream: [get('/v1/numbers/{numberId}'), { method: 'POST', path: '/v1/numbers/{numberId}/termination' }],
    input: { numberId: uuid, terminationDate },
    async run(client, input) {
      assertNotPast(String(input.terminationDate));
      const path = `/v1/numbers/${segment(input.numberId)}`;
      const line = asObject(await client.get(path)) ?? {};
      if (line.state !== 'READY' && line.state !== 'SUSPENDED') {
        throw new Error(`Refused: the line is not in service (state ${shownStatus(line.state)}), so there is nothing to end. Nothing was sent.`);
      }
      if (line.terminationScheduledAt !== null) {
        throw new Error(`Refused: the line is already scheduled to end (${shownDate(line.terminationScheduledAt)}). Nothing was sent.`);
      }
      const before = pick(line, LINE);
      const answer = await client.send('POST', `${path}/termination`, { terminationDate: input.terminationDate });
      const told = pick(answer, { activeUntil: plain, numberIds: ids });
      const others = Array.isArray(told.numberIds) ? (told.numberIds as string[]).filter(id => id !== input.numberId) : [];
      const after = await readAfter(() => client.get(path));
      const scheduledEnd = after?.terminationScheduledAt;
      const common = {
        numberId: input.numberId,
        terminationDate: input.terminationDate,
        activeUntil: told.activeUntil,
        ...(others.length > 0 ? { alsoEndingNumberIds: others } : {}),
      };
      if (typeof scheduledEnd === 'string' && scheduledEnd !== '') {
        return { termination: 'scheduled', ...common, scheduledEnd, state: plain(after!.state), before };
      }
      return { termination: 'unknown', ...common, before, note: TERMINATION_UNKNOWN };
    },
  },
];

/** Line states of a number that is still being set up. */
const SETTING_UP: ReadonlySet<string> = new Set(['PENDING', 'PROVISIONING']);

const ORDER_UNKNOWN =
  'Telgea accepted the order, but reading it back afterwards did not show it. Look it up with get_user_plan before ordering again.';
const TERMINATION_UNKNOWN =
  'Telgea accepted the termination, but did not show an end date when read afterwards. Look it up with get_user_plan or get_line before trying again.';

/** The answer of a read after a change, or undefined when it failed: the change itself was already sent. */
async function readAfter(read: () => Promise<unknown>): Promise<Json | undefined> {
  try {
    return asObject(await read());
  } catch {
    return undefined;
  }
}

/** How many local numbers a plan holds, or undefined when Telgea did not say. */
function numberCount(plan: Json): number | undefined {
  if (typeof plan.localNumberCount === 'number') return plan.localNumberCount;
  if (Array.isArray(plan.localNumbers)) return plan.localNumbers.length;
  return undefined;
}

/** A status or state from Telgea, shown in our own refusal only in the form of one. */
function shownStatus(value: unknown): string {
  return typeof value === 'string' && /^[A-Z_]{1,40}$/.test(value) ? value : 'unknown';
}

/** A date from Telgea, shown in our own refusal only in the form of one. */
function shownDate(value: unknown): string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(T[0-9:.]{1,18}Z?)?$/.test(value) ? value : 'date not given';
}

/** A termination date may be today or later (UTC), as Telgea requires; a past date is refused before anything is sent. */
function assertNotPast(date: string): void {
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error('terminationDate must be a valid date.');
  if (date < new Date().toISOString().slice(0, 10)) {
    throw new Error('Refused: terminationDate is in the past; Telgea accepts today or a later date. Nothing was sent.');
  }
}

/**
 * The cap of exactly this usage type and scope (organisation, team or user),
 * or undefined when there is none. The answer must hold the list: an answer
 * without it is not a no.
 */
async function matchingThreshold(
  client: TelgeaGatewayClient,
  input: Record<string, unknown>,
): Promise<{ entry: Json | undefined; currency: unknown }> {
  const answer = asObject(await client.get('/v1/cost-thresholds', query(input, ['usageType', 'teamId', 'userId'])));
  const list = answer?.thresholds;
  if (!Array.isArray(list)) throw new Error('Telgea answered without the list of cost thresholds, so nothing was removed.');
  const wanted = (entry: Json): boolean => {
    if (entry.usageType !== input.usageType) return false;
    if (input.userId !== undefined) return entry.userId === input.userId;
    if (input.teamId !== undefined) return entry.teamId === input.teamId && (entry.userId === undefined || entry.userId === null);
    return (entry.teamId === undefined || entry.teamId === null) && (entry.userId === undefined || entry.userId === null);
  };
  return { entry: list.map(asObject).find((entry): entry is Json => entry !== undefined && wanted(entry)), currency: plain(answer?.currency) };
}

/** Every cap of one usage type Telgea lists without a scope filter; an answer without the list is not a no. */
async function capsOfType(client: TelgeaGatewayClient, usageType: unknown): Promise<Json[]> {
  const list = asObject(await client.get('/v1/cost-thresholds', query({ usageType }, ['usageType'])))?.thresholds;
  if (!Array.isArray(list)) throw new Error('Telgea answered without the list of cost thresholds, so nothing was removed.');
  return list.map(asObject).filter((entry): entry is Json => entry !== undefined && entry.usageType === usageType);
}

/** How many numbers a data restriction reached, without the numbers themselves. */
function countOf(result: unknown): { numberCount?: number } {
  const list = asObject(result)?.numbers;
  return Array.isArray(list) ? { numberCount: list.length } : {};
}
