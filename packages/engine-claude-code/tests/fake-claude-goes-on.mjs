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
let merges = false;
const users = [];
const merged = new Set();
const answers = new Map();
const ask = (request) => new Promise((resolve) => { const id = 'ask-' + Math.random(); answers.set(id, resolve); send({ type: 'control_request', request_id: id, request }); });
// an older one (PLAIN) names what a turn answered only once that is over
let plain = false;
const stamp = (uuid, end) => (uuid && (!plain || end) ? { user_message_uuid: uuid, user_message_uuids: [uuid] } : {});
const init = (uuid) => system('init', { claude_code_version: plain ? '2.1.240' : '2.1.358', model: 'fixed-model', tools: [], mcp_servers: [], ...(uuid && !plain ? { user_message_uuids: [uuid] } : {}) });
const tasks = (...list) => system('background_tasks_changed', { tasks: list.map(([task_id, extra]) => ({ task_id, task_type: 'local_bash', description: 'make test', ...extra })) });
const said = (text, uuid) => send({ type: 'assistant', parent_tool_use_id: null, ...stamp(uuid),
  message: { id: 'm-' + Math.random(), role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 1 } } });
const result = (text, uuid) => {
  n++;
  send({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: n * 0.02, duration_ms: 1, duration_api_ms: 1, num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 3 }, modelUsage: { m: { inputTokens: 10 * n, outputTokens: 3 * n, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: n * 0.02, contextWindow: 200000, maxOutputTokens: 8192 } },
    permission_denials: [], ...(uuid ? stamp(uuid, true) : { origin: { kind: 'task-notification', producer: 'session-task' } }) });
};
const over = () => { system('task_notification', { task_id: 'b1', status: 'completed', output_file: '', summary: 'Background command "make test" completed (exit code 0)' }); tasks(); };
async function own(tool) {
  init();
  if (tool) {
    const input = { command: 'make upload' };
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-tool', role: 'assistant', content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input }], usage: { input_tokens: 0, output_tokens: 0 } } });
    await ask({ subtype: 'hook_callback', callback_id: hook, input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input }, tool_use_id: 'bash-1' });
    note({ hook: true });
    note({ permission: (await ask({ subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: 'bash-1' })).behavior });
  }
  said('uploaded');
  // an older one reads a message that waits between two steps, and answers both at once
  const read = merges && users.at(-1);
  if (read) merged.add(read);
  result('uploaded', read || undefined);
}
async function run(m) {
  if (merged.has(m.uuid)) return;
  const prompt = typeof m.message.content === 'string' ? m.message.content : m.message.content[0].text;
  if (prompt.includes('PLAIN')) plain = true;
  init(m.uuid);
  if (prompt.includes('ENDS_MEANWHILE')) { said('one moment', m.uuid); over(); }
  merges = prompt.includes('MERGES');
  const later = /IN_(\d+)/.exec(prompt);
  if (prompt.includes('WATCHER')) tasks(['w1', { ambient: true }]);
  if (prompt.includes('AWAITED')) {
    system('task_started', { task_id: 'a1', task_type: 'local_agent', description: 'Review the code', is_backgrounded: false, spawn_depth: 1 });
    if (prompt.includes('HANGS')) return;
    if (prompt.includes('LEAVES')) tasks(['b1', { parent_task_id: 'a1', owned_by_subagent: true }]);
    system('task_started', { task_id: 'c1', task_type: 'local_bash', description: 'pnpm test', is_backgrounded: false, owned_by_subagent: true });
    system('task_progress', { task_id: 'a1', description: 'Running the tests', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 } });
    system('task_notification', { task_id: 'c1', status: 'completed', output_file: '', summary: 'pnpm test' });
    system('task_updated', { task_id: 'a1', patch: { status: 'completed' } });
    system('task_notification', { task_id: 'a1', status: 'completed', output_file: '', summary: 'ok' });
  }
  if (prompt.includes('HANDED_OUT')) {
    tasks(['b1'], ['w1', { ambient: true }], ['t1', { task_type: 'in_process_teammate' }], ['a2', { task_type: 'local_agent', description: 'Check the docs', start_time: 1234 }]);
    setTimeout(() => system('task_progress', { task_id: 'a2', description: 'Reading README.md', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 } }), 100);
  } else if (prompt.includes('NESTED')) {
    tasks(['a2', { task_type: 'local_agent', description: undefined }], ['b1', { parent_task_id: 'a2', owned_by_subagent: true }]);
    system('task_updated', { task_id: 'a2' });
    system('task_progress', { task_id: 'a2' });
    setTimeout(() => tasks(['b1', { parent_task_id: 'a2', owned_by_subagent: true }]), 100);
  } else if (later || prompt.includes('SERVER')) tasks(['b1']);
  said('waiting', m.uuid);
  if (prompt.includes('AT_ONCE')) { tasks(['b1']); over(); }
  result('waiting', m.uuid);
  if (prompt.includes('AT_ONCE')) await own(false);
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
  if (m.type === 'user') users.push(m.uuid);
  if (m.type === 'user') turns = turns.then(() => run(m));
}
