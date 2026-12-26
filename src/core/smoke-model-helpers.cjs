'use strict';

// Background composer suggestions share the model endpoint with coding runs.
// Only match their system instruction, never text in a user's coding request.
function replyToCompletion(response, body) {
  if (body.tools?.length || !Array.isArray(body.input) || !body.input.some(item =>
    item.role === 'system' && JSON.stringify(item.content)?.includes('输入框提示词补全助手'))) return false;
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"continuation":""}' }] }],
    usage: { input_tokens: 0, output_tokens: 0 }
  }));
  return true;
}

module.exports = { replyToCompletion };
