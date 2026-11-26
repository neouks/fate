import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import type {Context, Message, UserMessage} from '@earendil-works/pi-ai';
import {calculateContextTokens, estimateTokens, SessionManager} from '@earendil-works/pi-coding-agent';

const CHECKPOINT_ENTRY = 'inventory-checkpoint';

export class InventorySession {
  private session: SessionManager;
  private anchor?: {messages: number; tokens: number; tools: string};

  constructor(private readonly dir: string, private readonly sourceText: string) {
    this.session = SessionManager.create(dir, dir);
    this.append({role: 'user', content: sourceText, timestamp: 0});
  }

  get messages(): Message[] {
    return this.session.buildSessionProjection().messages.map(message => {
      assert(message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult');
      return message;
    });
  }

  append(message: Message) {
    this.session.appendMessage(message);
  }

  reopen() {
    const before = this.messages;
    this.session = SessionManager.open(this.session.getSessionFile()!, this.dir);
    assert.deepEqual(this.messages, before);
  }

  anchorAfterAnswer(reply: Extract<Message, {role: 'assistant'}>, tools: Context['tools']) {
    // The final reply has already been appended. PI usage covers its input and output.
    const tokens = calculateContextTokens(reply.usage);
    this.anchor = tokens > 0 ? {messages: this.messages.length, tokens, tools: JSON.stringify(tools)} : undefined;
  }

  estimateThroughNextResult(systemPrompt: string, tools: Context['tools'], next: UserMessage, maxTokens: number): number {
    const messages = this.messages;
    const anchor = this.anchor?.tools === JSON.stringify(tools) ? this.anchor : undefined;
    const framing = 8;
    const estimate = (message: Message) => estimateTokens(message) + framing;
    const fixed = anchor?.tokens
      ?? estimate({role: 'system', content: systemPrompt, timestamp: 0}) + Math.ceil(Buffer.byteLength(JSON.stringify(tools ?? [])) / 3) + 24;
    const history = messages.slice(anchor?.messages ?? 0).reduce((total, message) => total + estimate(message), fixed);
    // Reserve both output caps plus a margin for the compact tool result and its framing.
    return history + estimate(next) + maxTokens * 2 + 64;
  }

  async rollover(checked: readonly number[]): Promise<number[]> {
    const oldFile = this.session.getSessionFile()!;
    const before = await readFile(oldFile, 'utf8');
    this.session.appendCustomEntry(CHECKPOINT_ENTRY, {checked: [...checked]});
    const persisted = await readFile(oldFile, 'utf8');
    assert(persisted.startsWith(before));

    const restored = SessionManager.open(oldFile, this.dir).getEntries().at(-1);
    assert(restored?.type === 'custom' && restored.customType === CHECKPOINT_ENTRY);
    assert.deepEqual(restored.data, {checked});
    const recovered = (restored.data as {checked: number[]}).checked;

    this.session = SessionManager.create(this.dir, this.dir);
    this.anchor = undefined;
    this.append({role: 'user', content: this.sourceText, timestamp: 0});
    this.append({role: 'user', content: 'Verified inventory IDs: ' + JSON.stringify(recovered), timestamp: 0});
    assert.equal(await readFile(oldFile, 'utf8'), persisted);
    return recovered;
  }
}
