// Read-only operational diagnostics. Never print credentials, contacts, message
// bodies or subjects; only dates, aggregate counts and sanitized failure reasons.
import { normalizeAutopilotConfig, prospectEligible, canAutonomouslySend } from '../booking-engine-worker/src/autopilot-policy.js';
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !token) throw new Error('Cloudflare audit credentials missing.');
const root = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const database = '281733ac-976d-4254-bc0e-df0e6eec3b88';
const parse = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
function safe(value) {
  return String(value || '').replaceAll(token, '[credential]').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [credential]').replace(/(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]+/g, '[credential]').slice(0, 650);
}
async function cf(path, init = {}) {
  const r = await fetch(root + path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const d = await r.json();
  if (!r.ok || !d.success) throw new Error(`Cloudflare audit (${r.status}): ${safe(JSON.stringify(d.errors || []))}`);
  return d.result;
}
let auditRowsRead = 0;
async function query(sql, params = []) {
  if (!/^\s*SELECT\b/i.test(sql)) throw new Error('Audit supports SELECT only.');
  const results = await cf(`/d1/database/${database}/query`, { method: 'POST', body: JSON.stringify({ sql, params }) });
  if (!results[0]?.success) throw new Error(`D1 audit: ${safe(results[0]?.error || 'query failed')}`);
  auditRowsRead += Number(results[0].meta?.rows_read || 0);
  return results[0].results || [];
}
async function section(name, work) {
  try { console.log(JSON.stringify({ section: name, result: await work() })); }
  catch (error) { console.log(JSON.stringify({ section: name, error: safe(error.message) })); }
}
console.log(JSON.stringify({ report: 'booking-engine-live-activity', generatedAt: new Date().toISOString(), readOnly: true }));
await section('worker', async () => {
  const schedules = await cf('/workers/scripts/rick-booking-engine/schedules');
  const settings = await cf('/workers/scripts/rick-booking-engine/settings');
  const bindings = settings.bindings || [];
  const keys = new Set(bindings.map(b => b.name));
  const names = ['OPENAI_API_KEY','MS_TENANT_ID','MS_CLIENT_ID','MS_CLIENT_SECRET','MS_NEW_OUTBOUND_CLIENT_ID','MS_NEW_OUTBOUND_CLIENT_SECRET'];
  const publicVars = Object.fromEntries(bindings.filter(b => ['MS_NEW_OUTBOUND_ENABLED','OPENAI_MODEL','OPENAI_RESEARCH_MODEL'].includes(b.name)).map(b => [b.name, b.text]));
  return { schedules: (Array.isArray(schedules) ? schedules : schedules.schedules || []).map(s => ({ cron: s.cron, createdAt: s.created_on, modifiedAt: s.modified_on })), credentialPresence: Object.fromEntries(names.map(k => [k, keys.has(k)])), vars: publicVars };
});
const [configRow] = await query("SELECT config_json FROM autopilot_config WHERE id='default'");
const config = normalizeAutopilotConfig(parse(configRow?.config_json));
await section('config', async () => ({ mode: config.mode, vendorCampaignEnabled: config.vendorCampaignEnabled,
  researchDailyTarget: config.researchDailyTarget, verifyDailyTarget: config.verifyDailyTarget,
  dailyInitialEmailLimit: config.dailyInitialEmailLimit, dailyFollowupEmailLimit: config.dailyFollowupEmailLimit,
  dailyAutoReplyLimit: config.dailyAutoReplyLimit, minFitScore: config.minFitScore, minConfidence: config.minConfidence,
  timezone: config.timezone, sendWindow: [config.sendWindowStartHour,config.sendWindowEndHour], weekdaysOnly: config.sendWeekdaysOnly,
  postalAddressPresent: !!config.businessPostalAddress, sendGate: canAutonomouslySend(config) }));
await section('sync', async () => {
  const rows = await query("SELECT provider,cursor,metadata_json,updated_at FROM sync_state WHERE provider IN ('microsoft-inbox','microsoft-inbox:contact@parmaentertainmentgroup.com','microsoft-new-outbound-verification','booking-d1-read-indexes-v1','booking-neighborhood-research-v1')");
  return rows.map(r => ({ kind: r.provider.includes('microsoft-inbox:') ? 'company-inbox' : r.provider,
    status: r.provider.startsWith('microsoft-inbox') ? (r.cursor ? 'cursor-present' : 'no-cursor') : r.cursor,
    updatedAt: r.updated_at, ...(r.provider === 'booking-neighborhood-research-v1' ? { coverage: parse(r.metadata_json) } : {}) }));
});
for (const type of ['autopilot-cycle','research']) await section(`latest-${type}`, async () => {
  const rows = await query('SELECT status,started_at,finished_at,summary_json,error_text FROM autopilot_runs WHERE run_type=? ORDER BY started_at DESC LIMIT 12', [type]);
  return rows.map(r => { const s = parse(r.summary_json); return { status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
    error: safe(r.error_text), mode: s.mode, campaign: s.campaign, verified: s.verified, discovered: s.discovered,
    coverage: s.coverage, vendorOutbound: s.vendorOutbound, outbound: s.outbound,
    inbound: s.inbound ? Object.fromEntries(Object.entries(s.inbound).filter(([,v]) => typeof v !== 'object')) : undefined }; });
});
await section('daily-campaigns', async () => {
  const rows = await query("SELECT provider,cursor,metadata_json FROM sync_state WHERE provider>='booking-campaign-day:' AND provider<'booking-campaign-day;' ORDER BY provider DESC LIMIT 35");
  return rows.map(r => { const m = parse(r.metadata_json); return { day: r.provider.slice('booking-campaign-day:'.length), status: r.cursor, startedAt: m.startedAt, finishedAt: m.finishedAt, error: safe(m.error) }; });
});
await section('run-trend-45-days', () => query("SELECT run_type,date(started_at) AS day,status,COUNT(*) AS count FROM autopilot_runs WHERE run_type IN ('research','autopilot-cycle') AND started_at>=datetime('now','-45 days') GROUP BY run_type,date(started_at),status ORDER BY day DESC LIMIT 150"));
await section('sends-45-days', () => query("SELECT date(created_at) AS day,event_type,COUNT(*) AS count FROM crm_events WHERE event_type IN ('autopilot_initial_sent','autopilot_followup_sent','autopilot_reply_sent') AND date(created_at)>=date('now','-45 days') GROUP BY event_type,date(created_at) ORDER BY day DESC"));
await section('outbound-records', () => query("SELECT status,COUNT(*) AS count,MAX(COALESCE(sent_at,created_at)) AS latest FROM messages WHERE direction='outbound' AND channel='email' GROUP BY status"));
await section('inbound-45-days', () => query("SELECT status,COUNT(*) AS count,MAX(COALESCE(received_at,created_at)) AS latest FROM messages WHERE direction='inbound' AND channel='email' AND COALESCE(received_at,created_at)>=datetime('now','-45 days') GROUP BY status"));
await section('prospect-status', () => query("SELECT profile,status,automation_safe,campaign_active,COUNT(*) AS count,MIN(next_action_at) AS nextAction FROM prospects GROUP BY profile,status,automation_safe,campaign_active"));
await section('prospect-gates', async () => {
  const rows = await query('SELECT profile,campaign_type,email,automation_safe,fit_score,confidence,suppressed,current_venue,room_preference,status,last_contacted_at,next_action_at,campaign_active,metadata_json FROM prospects');
  const blockers = {}; let baseEligible = 0, initialCandidates = 0, dueCandidates = 0;
  for (const p of rows) {
    const result = prospectEligible(config, p);
    if (result.ok) { baseEligible++; if (!p.last_contacted_at && !Number(p.campaign_active)) initialCandidates++;
      if (Number(p.campaign_active) && p.next_action_at && p.next_action_at<=new Date().toISOString()) dueCandidates++; }
    else { const reason = result.reason.startsWith('Outreach is paused until') ? 'Active outreach hold' : result.reason; blockers[reason] = (blockers[reason] || 0)+1; }
  }
  return { total: rows.length, passesBaseGate: baseEligible, initialCandidatesBeforeRecipientChecks: initialCandidates, dueCandidatesBeforeRecipientChecks: dueCandidates, blockers };
});
console.log(JSON.stringify({ section: 'audit-cost', rowsRead: auditRowsRead }));
