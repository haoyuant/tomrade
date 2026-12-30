// Stands in for the Claude Code CLI resuming a session whose background command never finished (recorded with
// 2.1.358, 2026-12-30): it first runs a turn of its own on the "stopped" notice, whose result names no message and
// carries the origin task-notification, and only then the person's message, stamped from its init on. In a live
// session the same turn comes when a background command ends (GOES_ON).
import readline from 'node:readline';
import fs from 'node:fs';
const log = process.env.TOMRADE_TEST_LOG;
const send = (value) => process.stdout.write(JSON.stringify({ session_id: 'fake-claude-session', uuid: 'u-' + Math.random(), ...value }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (value) => fs.appendFileSync(log, JSON.stringify(value) + '\n');
note({ spawn: process.pid });
let n = 0;
let noticed = false;
let cut;
let dropped = false;
const answers = new Map();
const stamp = (uuid) => (uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {});
const init = (uuid) => send({ type: 'system', subtype: 'init', model: 'fixed-model', tools: [], mcp_servers: [], ...(uuid ? { user_message_uuids: [uuid] } : {}) });
const said = (text, uuid) => send({ type: 'assistant', parent_tool_use_id: null, ...stamp(uuid),
  message: { id: 'm-' + Math.random(), role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 1 } } });
const result = (text, uuid) => {
  n++;
  send({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: n * 0.02, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 3 }, modelUsage: { m: { inputTokens: 10 * n, outputTokens: 3 * n, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: n * 0.02, contextWindow: 200000, maxOutputTokens: 8192 } },
    permission_denials: [], ...(uuid ? stamp(uuid) : { origin: { kind: 'task-notification' } }) });
};
const notice = () => send({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'stopped', output_file: '', summary: 'The command did not finish' });
async function own(slow) {
  init();
  if (slow) {
    said('the tests were cut off');
    await Promise.race([sleep(500), new Promise((r) => { cut = r; })]);
  }
  result('');
  await sleep(50);
}
async function run(m) {
  const prompt = typeof m.message.content === 'string' ? m.message.content : m.message.content[0].text;
  if (!noticed) {
    noticed = true;
    if (prompt.includes('LATE_NOTICE')) await sleep(300);
    notice();
    if (prompt.includes('TWO_NOTICES')) { notice(); await own(false); }
    await own(/SLOW_NOTICE|TWO_NOTICES/.test(prompt));
  }
  if (dropped) return;
  note({ answering: prompt.split('\n')[0] });
  init(m.uuid);
  if (prompt.includes('ASK')) {
    const id = 'ask-' + n;
    const answer = new Promise((r) => answers.set(id, r));
    send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'make release' }, tool_use_id: 'bash-1' } });
    note({ permission: (await answer).behavior });
  }
  said('released', m.uuid);
  result('released', m.uuid);
  if (prompt.includes('GOES_ON')) turns = turns.then(async () => { await sleep(100); notice(); await own(true); });
}
let turns = Promise.resolve();
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  note(m);
  if (m.type === 'control_response') answers.get(m.response.request_id)?.(m.response.response);
  if (m.type === 'control_request') {
    if (m.request.subtype === 'interrupt') { dropped = !!m.request.cancel_queued; cut?.(); await sleep(60); }
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
      response: m.request.subtype === 'initialize' ? { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [], account: {} } : {} } });
  }
  if (m.type === 'user') turns = turns.then(() => run(m));
}
