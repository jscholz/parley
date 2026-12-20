import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { plain } from './conversations.mjs';

export const randomId = prefix => prefix + randomBytes(12).toString('hex');

export async function runTurn({ chats, id, input, factory, model, emit }) {
  let manager;
  const output = [];
  const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const response = {
    id: randomId('resp_'), object: 'response', status: 'completed',
    created_at: Math.floor(Date.now() / 1000), model, output, usage,
  };
  let message, failure, session, unsubscribe;
  function delta(text) {
    if (!message) {
      message = {
        type: 'message', id: randomId('msg_'), role: 'assistant',
        content: [{ type: 'output_text', text: '' }],
      };
      output.push(message);
    }
    message.content[0].text += text;
    emit('response.output_text.delta', {
      item_id: message.id, output_index: output.length - 1, content_index: 0, delta: text,
    });
  }

  function observe(event) {
    const { type, assistantMessageEvent: part, toolCallId: call_id } = event;
    if (type === 'message_update' && part.type === 'text_delta' && part.delta) {
      delta(part.delta);
    } else if (type === 'message_end' && event.message.role === 'assistant') {
      const m = event.message;
      failure = ['error', 'aborted'].includes(m.stopReason);
      if (m.usage) {
        usage.input_tokens += m.usage.input + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
        usage.output_tokens += m.usage.output;
        usage.total_tokens += m.usage.totalTokens;
      }
      const text = plain(m.content);
      if (!message && text) delta(text);
      if (message) message.content[0].text = text;
      message = undefined;
    } else if (type === 'tool_execution_start') {
      const item = {
        type: 'function_call', id: call_id, call_id, name: event.toolName,
        arguments: JSON.stringify(event.args),
      };
      emit('response.output_item.added', { output_index: output.push(item) - 1, item });
    } else if (type === 'tool_execution_end') {
      const item = {
        type: 'function_call_output', call_id,
        output: plain(event.result.content) || (event.isError ? 'Tool failed' : ''),
      };
      emit('response.output_item.done', { output_index: output.push(item) - 1, item });
    }
  }

  try {
    manager = chats.open(id);
    ({ session } = await factory(manager));
    unsubscribe = session.subscribe(observe);
    await session.prompt(input, { expandPromptTemplates: false });
    if (failure) throw new Error('Pi did not finish the turn');
    chats.save(id, manager, response.id);
  } catch (err) {
    // A failed first turn can still have persisted messages.
    if (manager && existsSync(manager.getSessionFile())) chats.files.set(id, manager.getSessionFile());
    console.error('Pi turn failed:', err?.name);
    response.status = 'failed';
    response.error = { type: 'server_error', message: 'Pi turn failed. Check model credentials and provider availability.' };
    emit('response.error', { error: response.error });
  } finally {
    unsubscribe?.();
    session?.dispose();
  }
  emit('response.completed', { response });
  return response;
}
