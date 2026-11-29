// Ordering and ending subscriptions and lines through the embedded gateway: only the user and the market can be given,
// what is there is read first and refused when it is not in service, and the outcome is read back afterwards.
import { describe, expect, it, vi } from 'vitest';
import { createTelgeaGateway, telgeaToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { GATEWAY_WRITES, isListedWrite, TelgeaGatewayClient } from '../src/telgea/gateway-client.js';
import { SecretRedactor } from '../src/upstream-http.js';

const KEY = 'qqqqwwwwzzzzxxxx1';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const LINE_ID = '22222222-2222-4222-8222-222222222222';
const TRAVEL_ID = '66666666-6666-4666-8666-666666666666';
const TEAM_ID = '33333333-3333-4333-8333-333333333333';
const FUTURE = '2099-12-31';
const SIM = { iccid: '8945000000000000001', activationCode: 'LPA:1$smdp.example$ACTIVATIONSECRET', pukOne: '11112222' };

const LINE = {
  id: LINE_ID,
  type: 'local',
  countryCode: 'DK',
  phoneNumber: '+4511223344',
  state: 'READY',
  sim: SIM,
  userId: USER_ID,
  createdAt: '2026-01-01T00:00:00Z',
  stateUpdatedAt: '2026-01-02T00:00:00Z',
  activatedAt: '2026-01-02T00:00:00Z',
  terminationScheduledAt: null,
};
const PLAN_LINE = { id: LINE_ID, type: 'local', countryCode: 'DK', phoneNumber: '+4511223344', state: 'READY', sim: SIM };
const PLAN = {
  userId: USER_ID,
  email: 'jane@example.com',
  firstName: 'Jane',
  lastName: 'Doe',
  status: 'ACTIVE',
  teamId: TEAM_ID,
  localNumber: PLAN_LINE,
  localNumbers: [PLAN_LINE],
  localNumberCount: 1,
  travelNumber: null,
  terminationScheduledAt: null,
};
const NO_PLAN = { ...PLAN, status: 'INACTIVE', localNumber: null, localNumbers: [], localNumberCount: 0 };

/** An answer of the stub: built into a fresh Response for every request. */
interface Reply {
  payload: unknown;
  status: number;
}

function json(payload: unknown, status = 200): Reply {
  return { payload, status };
}

function toResponse(reply: Reply): Response {
  return new Response(JSON.stringify(reply.payload), { status: reply.status, headers: { 'content-type': 'application/json' } });
}

type Answer = Reply | ((sent: number) => Reply);

/**
 * A Telgea that answers `METHOD /path` from a table; an answer given as a function gets how many changes (non-GET)
 * were sent before it, so a read before and a read after can differ.
 */
function stub(table: Record<string, Answer>) {
  let changes = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(url)).pathname;
    const answer = table[`${method} ${path}`];
    const response = toResponse(typeof answer === 'function' ? answer(changes) : (answer ?? json({}, 404)));
    if (method !== 'GET') changes += 1;
    return response;
  });
  const sent = () =>
    fetchImpl.mock.calls.map(([url, init]) => {
      const parsed = new URL(String(url));
      return `${init?.method ?? 'GET'} ${parsed.pathname}${parsed.search}`;
    });
  const bodies = () => fetchImpl.mock.calls.filter(([, init]) => init?.body !== undefined).map(([, init]) => JSON.parse(String(init!.body)));
  const changed = () => fetchImpl.mock.calls.some(([, init]) => (init?.method ?? 'GET') !== 'GET');
  return { fetchImpl, sent, bodies, changed };
}

function call(fetchImpl: typeof fetch, name: string, input: GatewayJsonObject) {
  return createTelgeaGateway({ apiKey: KEY, fetchImpl, policy: { enableWrites: true } }).callTool(name, input);
}

const NEW_TOOLS = ['order_user_plan', 'order_line', 'terminate_user_plan', 'terminate_line'];

describe('Telgea gateway: ordering and ending, the inputs', () => {
  it('takes only the user (or line) and the market or date: no price, billing, recipient or SIM field', () => {
    const fields = Object.fromEntries(
      telgeaToolCatalog.filter(tool => NEW_TOOLS.includes(tool.name)).map(tool => [tool.name, Object.keys(tool.inputSchema.properties as object).sort()]),
    );
    expect(fields).toEqual({
      order_user_plan: ['countryCode', 'userId'],
      order_line: ['countryCode', 'userId'],
      terminate_user_plan: ['terminationDate', 'userId'],
      terminate_line: ['numberId', 'terminationDate'],
    });
    const catalog = Object.fromEntries(telgeaToolCatalog.map(tool => [tool.name, tool]));
    expect(catalog.order_user_plan!.riskLevel).toBe('write');
    expect(catalog.order_line!.riskLevel).toBe('write');
    expect(catalog.terminate_user_plan!.riskLevel).toBe('destructive');
    expect(catalog.terminate_line!.riskLevel).toBe('destructive');
    for (const name of NEW_TOOLS) expect(catalog[name]!.enabledByDefault, name).toBe(false);
    for (const name of ['terminate_user_plan', 'terminate_line']) expect(catalog[name]!.description).toContain('cannot be undone');
  });

  it('refuses any other field, such as a price, a billing entity, a recipient or a SIM type, before anything is sent', async () => {
    const extra: GatewayJsonObject[] = [
      { price: 99 },
      { billingEntityId: TEAM_ID },
      { payee: 'Someone' },
      { paymentMethod: 'card' },
      { invoiceRecipient: 'a@example.com' },
      { currency: 'DKK' },
      { additionalNumber: false },
      { deleteUser: true },
      { simType: 'physical' },
      { iban: 'DK0000000000000000' },
    ];
    const valid: Record<string, GatewayJsonObject> = {
      order_user_plan: { userId: USER_ID, countryCode: 'DK' },
      order_line: { userId: USER_ID, countryCode: 'DK' },
      terminate_user_plan: { userId: USER_ID, terminationDate: FUTURE },
      terminate_line: { numberId: LINE_ID, terminationDate: FUTURE },
    };
    const { fetchImpl } = stub({});
    for (const name of NEW_TOOLS) {
      for (const field of extra) {
        const result = await call(fetchImpl, name, { ...valid[name]!, ...field });
        expect(result.isError, `${name} ${JSON.stringify(field)}`).toBe(true);
        expect(result.content[0]!.text).toMatch(/^Invalid input for /);
      }
      expect((await call(fetchImpl, name, { ...valid[name]!, countryCode: 'Denmark' })).isError, name).toBe(true);
      expect((await call(fetchImpl, name, { ...valid[name]!, terminationDate: '31-12-2099' })).isError, name).toBe(true);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is off without writes', async () => {
    const { fetchImpl } = stub({});
    const g = createTelgeaGateway({ apiKey: KEY, fetchImpl });
    for (const [name, input] of [
      ['order_user_plan', { userId: USER_ID, countryCode: 'DK' }],
      ['terminate_line', { numberId: LINE_ID, terminationDate: FUTURE }],
    ] as Array<[string, GatewayJsonObject]>) {
      expect((await g.callTool(name, input)).content[0]!.text).toBe('Writes are disabled. The embedding host has not enabled writes for this instance.');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Telgea gateway: ordering a subscription', () => {
  const plan = `/v1/user-plans/${USER_ID}`;

  it('orders for a user without one, sends only the user and the market, and reads the status back', async () => {
    for (const first of [json(NO_PLAN), json({}, 404)]) {
      const t = stub({
        [`GET ${plan}`]: sent => (sent === 0 ? first : json({ ...PLAN, status: 'PROVISIONING', localNumber: { ...PLAN_LINE, state: 'PROVISIONING' } })),
        'POST /v1/user-plans': json({ status: 'PROVISIONING', localNumberId: LINE_ID, travelNumberId: null }),
      });
      const result = await call(t.fetchImpl, 'order_user_plan', { userId: USER_ID, countryCode: 'dk' });
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      expect(t.sent()).toEqual([`GET ${plan}`, 'POST /v1/user-plans', `GET ${plan}`]);
      expect(t.bodies()).toEqual([{ userId: USER_ID, countryCode: 'DK' }]);
      expect(result.structuredContent).toEqual({
        ordered: true,
        userId: USER_ID,
        countryCode: 'DK',
        acceptedStatus: 'PROVISIONING',
        localNumberId: LINE_ID,
        status: 'PROVISIONING',
        localNumber: { id: LINE_ID, type: 'local', countryCode: 'DK', phoneNumber: '+4511223344', state: 'PROVISIONING' },
      });
      expect(JSON.stringify(result)).not.toMatch(/ACTIVATIONSECRET|8945000000000000001|"sim"/);
    }
  });

  it('refuses, sending nothing, when the user already has a subscription or Telgea’s answer does not say', async () => {
    for (const existing of [PLAN, { ...PLAN, status: 'PROVISIONING' }, { ...NO_PLAN, localNumberCount: 1 }, { ...PLAN, status: 'TERMINATING' }, {}]) {
      const t = stub({ [`GET ${plan}`]: json(existing), 'POST /v1/user-plans': json({ status: 'PROVISIONING' }) });
      const result = await call(t.fetchImpl, 'order_user_plan', { userId: USER_ID, countryCode: 'DK' });
      expect(result.isError, JSON.stringify(existing)).toBe(true);
      expect(result.content[0]!.text).toMatch(/^Refused: .*Nothing was sent\.$/);
      expect(t.changed()).toBe(false);
    }
  });

  it('orders nothing when the read before fails for another reason than not found', async () => {
    const t = stub({ [`GET ${plan}`]: json({}, 403), 'POST /v1/user-plans': json({ status: 'PROVISIONING' }) });
    const result = await call(t.fetchImpl, 'order_user_plan', { userId: USER_ID, countryCode: 'DK' });
    expect(result.content[0]!.text).toMatch(/^Telgea API request failed with HTTP 403 \(GET\)/);
    expect(t.changed()).toBe(false);
  });

  it('says unknown, with a fixed text, when the read after fails', async () => {
    const t = stub({
      [`GET ${plan}`]: sent => (sent === 0 ? json(NO_PLAN) : json({}, 500)),
      'POST /v1/user-plans': json({ status: 'PROVISIONING', localNumberId: LINE_ID }),
    });
    const result = await call(t.fetchImpl, 'order_user_plan', { userId: USER_ID, countryCode: 'DK' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ordered: true, acceptedStatus: 'PROVISIONING', status: 'unknown' });
    expect((result.structuredContent as { note: string }).note).toMatch(/^Telgea accepted the order, but reading it back afterwards did not show it\./);
  });
});

describe('Telgea gateway: ordering another number', () => {
  const plan = `/v1/user-plans/${USER_ID}`;
  const held = (...items: unknown[]) => json({ page: 1, pageSize: 100, itemsCount: items.length, items });

  it('orders another number for an active subscription and reads the new line back', async () => {
    const t = stub({
      [`GET ${plan}`]: json(PLAN),
      'GET /v1/numbers': held(LINE, { ...LINE, id: TRAVEL_ID, state: 'SUSPENDED' }),
      'POST /v1/numbers': json({ numberId: LINE_ID, state: 'PROVISIONING' }, 202),
      [`GET /v1/numbers/${LINE_ID}`]: json({ ...LINE, state: 'PROVISIONING', phoneNumber: null, sim: null, activatedAt: null }),
    });
    const result = await call(t.fetchImpl, 'order_line', { userId: USER_ID, countryCode: 'DK' });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(t.sent()).toEqual([`GET ${plan}`, `GET /v1/numbers?userId=${USER_ID}&pageSize=100`, 'POST /v1/numbers', `GET /v1/numbers/${LINE_ID}`]);
    // additionalNumber is ours, always true: the tool exists to add a number, and no caller can set it.
    expect(t.bodies()).toEqual([{ userId: USER_ID, countryCode: 'DK', additionalNumber: true }]);
    expect(result.structuredContent).toMatchObject({ ordered: true, numberId: LINE_ID, acceptedState: 'PROVISIONING', state: 'PROVISIONING' });
    expect(JSON.stringify(result)).not.toMatch(/ACTIVATIONSECRET|"sim"/);
  });

  it('refuses, sending nothing, when the subscription is not active, is ending, or Telgea does not say', async () => {
    for (const existing of [NO_PLAN, { ...PLAN, status: 'TERMINATING' }, { ...PLAN, terminationScheduledAt: '2099-01-01T00:00:00.000Z' }, { ...PLAN, terminationScheduledAt: undefined }]) {
      const t = stub({ [`GET ${plan}`]: json(existing), 'GET /v1/numbers': held(LINE), 'POST /v1/numbers': json({ numberId: LINE_ID }, 202) });
      const result = await call(t.fetchImpl, 'order_line', { userId: USER_ID, countryCode: 'DK' });
      expect(result.isError, JSON.stringify(existing)).toBe(true);
      expect(result.content[0]!.text).toMatch(/^Refused: .*Nothing was sent\.$/);
      expect(t.changed()).toBe(false);
    }
  });

  it('refuses, sending nothing, while another number of the user is still being set up', async () => {
    // A just-ordered line has no state yet; PENDING and PROVISIONING are being set up. A retry after a lost answer would
    // otherwise buy a second number.
    for (const state of ['PENDING', 'PROVISIONING', null, undefined]) {
      const t = stub({ [`GET ${plan}`]: json(PLAN), 'GET /v1/numbers': held(LINE, { ...LINE, id: TRAVEL_ID, state }), 'POST /v1/numbers': json({ numberId: LINE_ID }, 202) });
      const result = await call(t.fetchImpl, 'order_line', { userId: USER_ID, countryCode: 'DK' });
      expect(result.isError, String(state)).toBe(true);
      expect(result.content[0]!.text).toMatch(/^Refused: the user already has a number being set up \(state [A-Za-z_]+\)\..*Nothing was sent\.$/);
      expect(t.changed()).toBe(false);
    }
  });

  it('sends nothing when the list of the user’s lines cannot be read or is left out', async () => {
    for (const list of [json({}, 500), json({ itemsCount: 1 })]) {
      const t = stub({ [`GET ${plan}`]: json(PLAN), 'GET /v1/numbers': list, 'POST /v1/numbers': json({ numberId: LINE_ID }, 202) });
      const result = await call(t.fetchImpl, 'order_line', { userId: USER_ID, countryCode: 'DK' });
      expect(result.isError).toBe(true);
      expect(t.changed()).toBe(false);
    }
  });

  it('says unknown when Telgea’s answer names no line or the read after fails', async () => {
    for (const [answer, after] of [
      [json({ state: 'PROVISIONING' }, 202), json(LINE)],
      [json({ numberId: LINE_ID, state: 'PROVISIONING' }, 202), json({}, 500)],
    ] as Array<[Reply, Reply]>) {
      const t = stub({ [`GET ${plan}`]: json(PLAN), 'GET /v1/numbers': held(LINE), 'POST /v1/numbers': answer, [`GET /v1/numbers/${LINE_ID}`]: after });
      const result = await call(t.fetchImpl, 'order_line', { userId: USER_ID, countryCode: 'DK' });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ ordered: true, state: 'unknown' });
    }
  });
});

describe('Telgea gateway: ending a subscription', () => {
  const plan = `/v1/user-plans/${USER_ID}`;
  const lines = { page: 1, pageSize: 100, itemsCount: 2, items: [{ ...LINE, sim: undefined }, { ...LINE, id: TRAVEL_ID, type: 'travel', phoneNumber: null }] };
  const scheduled = { ...PLAN, status: 'TERMINATING', terminationScheduledAt: '2099-12-31T00:00:00.000Z' };
  const told = { terminationDate: FUTURE, activeUntil: '2100-01-31T00:00:00.000Z', numberIds: [LINE_ID, TRAVEL_ID] };

  it('reads the subscription and its lines, ends it, and reads the end date back', async () => {
    const t = stub({
      [`GET ${plan}`]: sent => json(sent === 0 ? PLAN : scheduled),
      'GET /v1/numbers': json(lines),
      [`POST ${plan}/termination`]: json(told, 202),
    });
    const result = await call(t.fetchImpl, 'terminate_user_plan', { userId: USER_ID, terminationDate: FUTURE });
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(t.sent()).toEqual([`GET ${plan}`, `GET /v1/numbers?userId=${USER_ID}&pageSize=100`, `POST ${plan}/termination`, `GET ${plan}`]);
    // Never deleteUser, never numberId: the whole subscription ends and the user stays.
    expect(t.bodies()).toEqual([{ terminationDate: FUTURE }]);
    const line = { id: LINE_ID, type: 'local', countryCode: 'DK', phoneNumber: '+4511223344', state: 'READY', userId: USER_ID, createdAt: '2026-01-01T00:00:00Z', activatedAt: '2026-01-02T00:00:00Z' };
    expect(result.structuredContent).toEqual({
      termination: 'scheduled',
      userId: USER_ID,
      terminationDate: FUTURE,
      activeUntil: '2100-01-31T00:00:00.000Z',
      endingNumberIds: [LINE_ID, TRAVEL_ID],
      scheduledEnd: '2099-12-31T00:00:00.000Z',
      status: 'TERMINATING',
      before: {
        userId: USER_ID,
        status: 'ACTIVE',
        teamId: TEAM_ID,
        localNumberCount: 1,
        terminationScheduledAt: null,
        lines: [line, { ...line, id: TRAVEL_ID, type: 'travel', phoneNumber: null }],
      },
    });
  });

  it('says in before when Telgea counts more lines than the 100 it listed', async () => {
    const t = stub({
      [`GET ${plan}`]: sent => json(sent === 0 ? PLAN : scheduled),
      'GET /v1/numbers': json({ ...lines, itemsCount: 140 }),
      [`POST ${plan}/termination`]: json(told, 202),
    });
    const result = await call(t.fetchImpl, 'terminate_user_plan', { userId: USER_ID, terminationDate: FUTURE });
    expect(result.structuredContent).toMatchObject({ termination: 'scheduled', before: { linesTruncated: true, lineCount: 140 } });
  });

  it('refuses, sending nothing, what is not active, already ending, without its lines, or a past date', async () => {
    const cases: Array<[GatewayJsonObject, unknown, unknown]> = [
      [{ userId: USER_ID, terminationDate: FUTURE }, { ...PLAN, status: 'TERMINATING' }, lines],
      [{ userId: USER_ID, terminationDate: FUTURE }, NO_PLAN, lines],
      [{ userId: USER_ID, terminationDate: FUTURE }, { ...PLAN, status: 'PROVISIONING' }, lines],
      [{ userId: USER_ID, terminationDate: FUTURE }, { ...PLAN, terminationScheduledAt: '2099-01-01T00:00:00.000Z' }, lines],
      [{ userId: USER_ID, terminationDate: FUTURE }, { ...PLAN, terminationScheduledAt: undefined }, lines],
      [{ userId: USER_ID, terminationDate: FUTURE }, PLAN, { itemsCount: 0 }],
      [{ userId: USER_ID, terminationDate: '2000-01-01' }, PLAN, lines],
    ];
    for (const [input, before, list] of cases) {
      const t = stub({ [`GET ${plan}`]: json(before), 'GET /v1/numbers': json(list), [`POST ${plan}/termination`]: json(told, 202) });
      const result = await call(t.fetchImpl, 'terminate_user_plan', input);
      expect(result.isError, JSON.stringify([input, before, list])).toBe(true);
      expect(result.content[0]!.text).toMatch(/(Nothing was sent\.|so nothing was sent\.)$/);
      expect(t.changed()).toBe(false);
    }
  });

  it('says unknown, with what was there, when Telgea shows no end date after or the read fails', async () => {
    for (const after of [json(PLAN), json({}, 500)]) {
      const t = stub({ [`GET ${plan}`]: sent => (sent === 0 ? json(PLAN) : after), 'GET /v1/numbers': json(lines), [`POST ${plan}/termination`]: json(told, 202) });
      const result = await call(t.fetchImpl, 'terminate_user_plan', { userId: USER_ID, terminationDate: FUTURE });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ termination: 'unknown', before: { status: 'ACTIVE' }, endingNumberIds: [LINE_ID, TRAVEL_ID] });
      expect(result.structuredContent).not.toHaveProperty('scheduledEnd');
      expect((result.structuredContent as { note: string }).note).toMatch(/^Telgea accepted the termination, but did not show an end date/);
    }
  });
});

describe('Telgea gateway: ending a line', () => {
  const line = `/v1/numbers/${LINE_ID}`;
  const told = { terminationDate: FUTURE, activeUntil: null, numberIds: [LINE_ID, TRAVEL_ID] };

  it('reads the line, ends it, says which other line ends with it, and reads the end date back', async () => {
    for (const state of ['READY', 'SUSPENDED']) {
      const t = stub({
        [`GET ${line}`]: sent => json(sent === 0 ? { ...LINE, state } : { ...LINE, state, terminationScheduledAt: '2099-12-31T00:00:00.000Z' }),
        [`POST ${line}/termination`]: json(told, 202),
      });
      const result = await call(t.fetchImpl, 'terminate_line', { numberId: LINE_ID, terminationDate: FUTURE });
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      expect(t.sent()).toEqual([`GET ${line}`, `POST ${line}/termination`, `GET ${line}`]);
      expect(t.bodies()).toEqual([{ terminationDate: FUTURE }]);
      expect(result.structuredContent).toEqual({
        termination: 'scheduled',
        numberId: LINE_ID,
        terminationDate: FUTURE,
        activeUntil: null,
        alsoEndingNumberIds: [TRAVEL_ID],
        scheduledEnd: '2099-12-31T00:00:00.000Z',
        state,
        before: {
          id: LINE_ID,
          type: 'local',
          countryCode: 'DK',
          phoneNumber: '+4511223344',
          state,
          userId: USER_ID,
          createdAt: '2026-01-01T00:00:00Z',
          stateUpdatedAt: '2026-01-02T00:00:00Z',
          activatedAt: '2026-01-02T00:00:00Z',
          terminationScheduledAt: null,
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/ACTIVATIONSECRET|8945000000000000001|"sim"/);
    }
  });

  it('refuses, sending nothing, a line not in service, one already ending, an unclear answer or a past date', async () => {
    const cases: Array<[GatewayJsonObject, unknown]> = [
      [{ numberId: LINE_ID, terminationDate: FUTURE }, { ...LINE, state: 'DEACTIVATED' }],
      [{ numberId: LINE_ID, terminationDate: FUTURE }, { ...LINE, state: 'PROVISIONING' }],
      [{ numberId: LINE_ID, terminationDate: FUTURE }, { ...LINE, state: 'PORTED_OUT' }],
      [{ numberId: LINE_ID, terminationDate: FUTURE }, { ...LINE, terminationScheduledAt: '2099-01-01T00:00:00.000Z' }],
      [{ numberId: LINE_ID, terminationDate: FUTURE }, { ...LINE, terminationScheduledAt: undefined }],
      [{ numberId: LINE_ID, terminationDate: FUTURE }, {}],
      [{ numberId: LINE_ID, terminationDate: '2000-01-01' }, LINE],
    ];
    for (const [input, before] of cases) {
      const t = stub({ [`GET ${line}`]: json(before), [`POST ${line}/termination`]: json(told, 202) });
      const result = await call(t.fetchImpl, 'terminate_line', input);
      expect(result.isError, JSON.stringify([input, before])).toBe(true);
      expect(result.content[0]!.text).toMatch(/^Refused: .*Nothing was sent\.$/);
      expect(t.changed()).toBe(false);
    }
  });

  it('says unknown when Telgea shows no end date after or the read fails', async () => {
    for (const after of [json(LINE), json({}, 500)]) {
      const t = stub({ [`GET ${line}`]: sent => (sent === 0 ? json(LINE) : after), [`POST ${line}/termination`]: json({ ...told, numberIds: [LINE_ID] }, 202) });
      const result = await call(t.fetchImpl, 'terminate_line', { numberId: LINE_ID, terminationDate: FUTURE });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ termination: 'unknown', before: { state: 'READY' } });
      expect(result.structuredContent).not.toHaveProperty('alsoEndingNumberIds');
    }
  });
});

describe('Telgea gateway client: the fixed list of changes', () => {
  it('lists every change a gateway tool declares, and nothing a tool does not', () => {
    const declared = telgeaToolCatalog.flatMap(tool => tool.upstream.filter(operation => operation.method !== 'GET'));
    for (const operation of declared) {
      expect(isListedWrite(operation.method, operation.path.replace(/\{[^}]+\}/g, LINE_ID)), `${operation.method} ${operation.path}`).toBe(true);
    }
    const shapes = new Set(declared.map(operation => `${operation.method} ${operation.path.replace(/\{[^}]+\}/g, '{id}')}`));
    expect(GATEWAY_WRITES.length).toBe(shapes.size);
  });

  it('refuses any other change before anything is sent', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => toResponse(json({})));
    const client = new TelgeaGatewayClient({ apiKey: KEY, redactor: new SecretRedactor(), fetchImpl });
    for (const [method, path] of [
      ['POST', '/v1/users'],
      ['DELETE', `/v1/users/${USER_ID}`],
      ['POST', `/v1/numbers/${LINE_ID}/sim-replacement`],
      ['POST', `/v1/user-plans/${USER_ID}/suspension`],
      ['POST', '/v1/port-ins'],
      ['PUT', '/v1/user-plans'],
      ['POST', `/v1/numbers/${LINE_ID}/termination/extra`],
    ] as Array<['POST' | 'PUT' | 'DELETE', string]>) {
      await expect(client.send(method, path, {}), `${method} ${path}`).rejects.toThrow(/not on the gateway's fixed list/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
