import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../worker.js';

test('immediate and scheduled deliveries use the same explicit recipients', async () => {
  const subscribers = [
    { phone: '+17025550101', name: 'A', tags: ['Nevada'], status: 'active' },
    { phone: '+17025550102', name: 'B', tags: ['California'], status: 'active' },
    { phone: '+17025550103', name: 'C', tags: ['Nevada'], status: 'stopped' },
  ];
  const cases = [
    [{ tags: [], extraNumbers: ['7025550104'] }, ['+17025550104']],
    [{ tags: ['Nevada'], extraNumbers: ['7025550101', '7025550104', '7025550104'] }, ['+17025550101', '+17025550104']],
    [{ allSubscribers: true, tags: [], extraNumbers: [] }, ['+17025550101', '+17025550102']],
    [{ tags: [], extraNumbers: [] }, []],
  ];
  const originalFetch = globalThis.fetch;
  try {
    for (const [selection, expected] of cases) {
      const store = new Map([['subscribers', JSON.stringify({ subscribers })]]);
      const environment = { ...env(), TWILIO_ACCOUNT_SID: 'test', TWILIO_AUTH_TOKEN: 'test', TWILIO_FROM_NUMBER: '+17025550000', SUBSCRIBERS_KV: {
        async get(key) { return store.get(key) ?? null; },
        async put(key, value) { store.set(key, value); },
      } };
      const deliveries = [];
      globalThis.fetch = async (url, options) => {
        assert.match(String(url), /^https:\/\/api\.twilio\.com\//);
        deliveries.push(new URLSearchParams(options.body).get('To'));
        return Response.json({ sid: 'mock' });
      };
      const post = (path, body) => worker.fetch(new Request(`https://sms-blast.test${path}`, {
        method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }), environment, {});
      const immediate = await post('/api/send', { ...selection, message: 'test', blastId: 'test' });
      assert.equal(immediate.status, expected.length ? 200 : 400);
      assert.deepEqual(deliveries, expected);
      deliveries.length = 0;
      const scheduled = await post('/api/scheduled', { ...selection, message: 'test', sendAt: '2020-01-01T00:00:00Z' });
      assert.equal(scheduled.status, expected.length ? 200 : 400);
      let scheduledWork;
      await worker.scheduled({}, environment, { waitUntil(promise) { scheduledWork = promise; } });
      await scheduledWork;
      assert.deepEqual(deliveries, expected);
    }
  } finally { globalThis.fetch = originalFetch; }
});

const adminHeaders = { 'X-Admin-Token': 'test-admin' };

function env() {
  return {
    ADMIN_TOKEN: 'test-admin',
    PAYMENT_HUB_TOKEN: 'test-payment',
    openai_api_key: 'test-openai',
    SUBSCRIBERS_KV: {
      async get() { return null; },
      async put() {},
    },
  };
}

function calendarPayload() {
  return {
    items: [{
      id: 'show-1',
      summary: 'Rick Parma Live',
      location: 'The Smith Center',
      start: { dateTime: '2026-11-14T19:00:00-08:00' },
      end: { dateTime: '2026-11-14T21:00:00-08:00' },
      htmlLink: 'https://calendar.google.com/show-1',
    }],
  };
}

test('calendar endpoint returns normalized upcoming RickParma.com events', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /googleapis\.com\/calendar\/v3/);
    assert.equal(options.headers.Referer, 'https://rickparma.com/');
    return Response.json(calendarPayload());
  };
  try {
    const response = await worker.fetch(new Request('https://sms-blast.test/api/ai-writer/calendar', { headers: adminHeaders }), env(), {});
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.events[0], {
      id: 'show-1',
      title: 'Rick Parma Live',
      location: 'The Smith Center',
      description: '',
      start: '2026-11-14T19:00:00-08:00',
      end: '2026-11-14T21:00:00-08:00',
      url: 'https://calendar.google.com/show-1',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AI draft fetches the selected event server-side and uses the Responses API', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('googleapis.com')) return Response.json(calendarPayload());
    if (String(url).includes('api.openai.com')) {
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'gpt-6-luna');
      assert.equal(body.store, false);
      assert.deepEqual(body.reasoning, { effort: 'none' });
      assert.deepEqual(body.text, { verbosity: 'low' });
      assert.equal(body.max_output_tokens, 2000);
      assert.match(body.input, /The Smith Center/);
      assert.match(body.input, /Make it upbeat/);
      return Response.json({ output: [{ content: [{ type: 'output_text', text: 'Hey {{first_name}}! Join me at The Smith Center.' }] }] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const response = await worker.fetch(new Request('https://sms-blast.test/api/ai-writer/draft', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'show-1', prompt: 'Make it upbeat' }),
    }), env(), {});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).draft, 'Hey {{first_name}}! Join me at The Smith Center.');
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('prompt-only drafts do not require a calendar request', async () => {
  const originalFetch = globalThis.fetch;
  let calendarCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('googleapis.com')) calendarCalls++;
    const body = JSON.parse(options.body);
    assert.match(body.input, /holiday party bookings/);
    return Response.json({ output_text: 'Now booking holiday parties. Reply for availability!' });
  };
  try {
    const response = await worker.fetch(new Request('https://sms-blast.test/api/ai-writer/draft', {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Promote holiday party bookings' }),
    }), env(), {});
    assert.equal(response.status, 200);
    assert.equal(calendarCalls, 0);
    assert.equal((await response.json()).draft, 'Now booking holiday parties. Reply for availability!');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('draft generation remains behind admin authentication', async () => {
  const response = await worker.fetch(new Request('https://sms-blast.test/api/ai-writer/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'Write a booking message' }),
  }), env(), {});
  assert.equal(response.status, 401);
});

test('public calendar falls back to the Google ICS feed', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('googleapis.com')) return new Response('blocked', { status: 403 });
    assert.match(String(url), /calendar\.google\.com\/calendar\/ical/);
    return new Response('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:show-2\nSUMMARY:Easys Cocktail Lounge\nLOCATION:Las Vegas\nDTSTART:20991113T200000\nDTEND:20991113T230000\nEND:VEVENT\nEND:VCALENDAR', { headers: { 'Content-Type': 'text/calendar' } });
  };
  try {
    const response = await worker.fetch(new Request('https://sms-blast.test/api/ai-writer/calendar'), env(), {});
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.events[0].title, 'Easys Cocktail Lounge');
    assert.equal(data.events[0].location, 'Las Vegas');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
