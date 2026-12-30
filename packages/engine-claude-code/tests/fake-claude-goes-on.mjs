// Stands in for the Claude Code CLI around a background command (recorded with 2.1.358, 2026-12-30): the turn that
// starts it ends while it runs; when it ends, the CLI says so, sends the set of tasks without it, and begins a turn
// of its own, unstamped, whose result carries the origin task-notification. A tool of that turn asks the hooks first.
import readline from 'node:readline';
import fs from 'node:fs';
const log = process.env.TOMRADE_TEST_LOG;
const send = (value) => process.stdout.write(JSON.stringify({ session_id: 'fake-claude-session', uuid: 'u-' + Math.random(), ...value }) + '\n');
const system = (subtype, value) => send({ type: 'system', subtype, ...value });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (value) => fs.appendFileSync(log, JSON.stringify(value) + '\n');
note({ spawn: process.pid });
let n = 0;
let hook;
const answers = new Map();
const ask = (request) => new Promise((resolve) => { const id = 'ask-' + Math.random(); answers.set(id, resolve); send({ type: 'control_request', request_id: id, request }); });
const stamp = (uuid) => (uuid ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {});
const init = (uuid) => system('init', { model: 'fixed-model', tools: [], mcp_servers: [], ...(uuid ? { user_message_uuids: [uuid] } : {}) });
const tasks = (...list) => system('background_tasks_changed', { tasks: list.map(([task_id, extra]) => ({ task_id, task_type: 'local_bash', description: 'make test', ...extra })) });
const said = (text, uuid) => send({ type: 'assistant', parent_tool_use_id: null, ...stamp(uuid),
  message: { id: 'm-' + Math.random(), role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 1 } } });
const result = (text, uuid) => {
  n++;
  send({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: n * 0.02, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 3 }, modelUsage: { m: { inputTokens: 10 * n, outputTokens: 3 * n, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: n * 0.02, contextWindow: 200000, maxOutputTokens: 8192 } },
    permission_denials: [], ...(uuid ? stamp(uuid) : { origin: { kind: 'task-notification', producer: 'session-task' } }) });
};
const over = () => { system('task_notification', { task_id: 'b1', status: 'completed', output_file: '', summary: 'Background command "make test" completed (exit code 0)' }); tasks(); };
// TASK_<id>_<ms> begins one of several, OVER_<id> ends one within the turn, and the turn about what ended follows at once.
const live = new Set();
const end = (...ids) => { for (const id of ids) { live.delete(id); system('task_notification', { task_id: id, status: 'completed', output_file: '', summary: id + ' is over' }); } tasks(...[...live].map((id) => [id])); };
async function own(tool) {
  init();
  if (tool) {
    const input = { command: 'make upload' };
    await ask({ subtype: 'hook_callback', callback_id: hook, input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input }, tool_use_id: 'bash-1' });
    note({ hook: true });
    note({ permission: (await ask({ subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: 'bash-1' })).behavior });
  }
  said('uploaded');
  result('uploaded');
}
async function run(m) {
  const prompt = typeof m.message.content === 'string' ? m.message.content : m.message.content[0].text;
  init(m.uuid);
  const later = /IN_(\d+)/.exec(prompt);
  if (prompt.includes('WATCHER')) tasks(['w1', { ambient: true }]);
  if (later || prompt.includes('SERVER')) tasks(['b1']);
  for (const [, id] of prompt.matchAll(/TASK_([a-z]+)/g)) { live.add(id); tasks(...[...live].map((x) => [x])); }
  const timed = [...prompt.matchAll(/TASK_([a-z]+)_(\d+)/g)];
  for (const [, id] of prompt.matchAll(/OVER_([a-z]+)/g)) end(id);
  said('waiting', m.uuid);
  if (prompt.includes('AT_ONCE')) { tasks(['b1']); over(); }
  result('waiting', m.uuid);
  if (prompt.includes('AT_ONCE')) await own(false);
  if (prompt.includes('THEN_OWN')) await own(false);
  for (const [, id, ms] of timed) setTimeout(() => { end(id); turns = turns.then(() => own(false)); }, Number(ms));
  if (later) setTimeout(() => {
    over();
    turns = turns.then(async () => {
      if (prompt.includes('GAP')) await sleep(150);
      await own(!prompt.includes('NO_TOOL'));
      if (prompt.includes('TWICE')) { over(); await own(prompt.includes('THEN_TOOL')); }
    });
  }, Number(later[1]));
}
let turns = Promise.resolve();
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  note(m);
  if (m.type === 'control_request' && m.request.subtype === 'set_permission_mode') note({ mode: m.request.mode });
  if (m.type === 'control_response') answers.get(m.response.request_id)?.(m.response.response);
  if (m.type === 'control_request') {
    if (m.request.subtype === 'initialize') hook = m.request.hooks.PreToolUse[0].hookCallbackIds[0];
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
      response: m.request.subtype === 'initialize' ? { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [], account: {} } : {} } });
  }
  if (m.type === 'user') turns = turns.then(() => run(m));
}
