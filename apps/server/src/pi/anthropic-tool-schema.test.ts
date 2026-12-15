import test from 'node:test';
import assert from 'node:assert/strict';
import type {Tool, ToolCall} from '@earendil-works/pi-ai';
import {normalizeContext} from '@earendil-works/pi-ai';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import {stream} from '@earendil-works/pi-ai/api/anthropic-messages';
import {buildModelSource} from './providerFromProfile.js';
import {nonStreamingFetch} from './nonStreaming.js';

// Data-only fixture: no registered application tool or task is executed.
const catalog = {
  name: 'catalog_note', description: 'Record one book or a batch of books.',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      title: {type: 'string', minLength: 1},
      shelf: {type: 'string'},
      titles: {type: 'array', minItems: 1, maxItems: 2, items: {type: 'string', minLength: 1}},
    },
    oneOf: [
      {required: ['title'], not: {required: ['titles']}},
      {required: ['titles'], not: {required: ['title']}},
    ],
  },
} satisfies Tool;

function capture() {
  const requests: Array<{tools: Array<{name: string; input_schema: Tool['parameters']; strict?: boolean}>}> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(await request.json());
    return Response.json({
      id: 'fixture', type: 'message', role: 'assistant', model: 'fixture',
      content: [{type: 'text', text: 'OK'}], stop_reason: 'end_turn', stop_sequence: null,
      usage: {input_tokens: 1, output_tokens: 1},
    });
  };
  return {requests, fetcher};
}

async function wireSchema(tool: Tool) {
  const {requests, fetcher} = capture();
  const source = await buildModelSource({id: 0, name: 'fixture', model: 'fixture',
    apiKey: 'fixture', baseURL: 'https://example.invalid', format: 'anthropic',
    contextWindowK: 32, maxTokens: 512, streaming: false});
  const result = await source.modelRuntime.completeSimple(source.model, {
    tools: [tool], messages: [{role: 'user', content: 'Check the catalogue.', timestamp: 0}],
  }, {fetch: fetcher, maxTokens: 64});
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(requests.length, 1);
  return requests[0]!.tools[0]!.input_schema;
}

function accepts(tool: Tool, arguments_: ToolCall['arguments']) {
  const call: ToolCall = {type: 'toolCall', id: 'fixture', name: tool.name, arguments: arguments_};
  try { validateToolArguments(tool, call); return true; } catch { return false; }
}

test('Anthropic wire schema retains oneOf and has the same validation outcomes as the backend', async () => {
  const before = structuredClone(catalog.parameters);
  const actual = await wireSchema(catalog);
  assert.deepEqual(actual, {...before, required: []});
  assert.deepEqual(catalog.parameters, before);
  const samples: Array<[ToolCall['arguments'], boolean]> = [
    [{title: 'Book A'}, true], [{titles: ['Book A', 'Book B']}, true],
    [{title: 'Book A', shelf: 'A1'}, true], [{shelf: 'A1'}, false],
    [{}, false], [{title: 'Book A', titles: ['Book B']}, false],
    [{titles: []}, false], [{titles: ['A', 'B', 'C']}, false],
    [{title: ''}, false], [{title: 'A', unexpected: true}, false],
  ];
  for (const [value, expected] of samples) {
    assert.equal(accepts(catalog, value), expected, JSON.stringify(value));
    assert.equal(accepts({...catalog, parameters: actual}, value), expected, JSON.stringify(value));
  }
});

test('Anthropic retains root constraints, references and nested schema without an allowlist', async () => {
  const parameters = {
    type: 'object', properties: {count: {$ref: '#/$defs/count'}, mode: {type: 'string'}},
    required: ['count'], additionalProperties: false, minProperties: 1, maxProperties: 2,
    $schema: 'http://json-schema.org/draft-07/schema#', $defs: {count: {type: 'integer', maximum: 20}},
    allOf: [{not: {properties: {count: {const: 0}}, required: ['count']}}],
    anyOf: [{required: ['count']}, {required: ['mode']}],
    if: {required: ['mode']}, then: {properties: {mode: {enum: ['single']}}},
  };
  assert.deepEqual(await wireSchema({...catalog, parameters}), parameters);
});

test('Anthropic strict conversion remains native and preserves optional nullable properties', async () => {
  const {requests, fetcher} = capture();
  const source = await buildModelSource({id: 0, name: 'fixture', model: 'fixture',
    apiKey: 'fixture', baseURL: 'https://example.invalid', format: 'anthropic',
    contextWindowK: 32, maxTokens: 512});
  const tool = {...catalog, parameters: {type: 'object',
    properties: {title: {type: 'string'}, shelf: {type: 'string'}}, required: ['title']},
    constrainedSampling: {type: 'json_schema', strict: 'require'}} satisfies Tool;
  const result = await stream({...source.model, api: 'anthropic-messages',
    compat: {supportsStrictTools: true}}, normalizeContext({tools: [tool],
    messages: [{role: 'user', content: 'Check the catalogue.', timestamp: 0}]}), {
    apiKey: 'fixture', maxTokens: 64, fetch: nonStreamingFetch(fetcher, 'anthropic-messages'),
  }).result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(requests[0]!.tools[0]!.strict, true);
  assert.deepEqual(requests[0]!.tools[0]!.input_schema, {
    type: 'object', properties: {title: {type: 'string'},
      shelf: {anyOf: [{type: 'string'}, {type: 'null'}]}},
    required: ['title', 'shelf'], additionalProperties: false,
  });
  assert.deepEqual(tool.parameters.required, ['title']);
});

test('A provider schema rejection is surfaced without retrying a weaker schema', async () => {
  const source = await buildModelSource({id: 0, name: 'fixture', model: 'fixture',
    apiKey: 'fixture', baseURL: 'https://example.invalid', format: 'anthropic',
    contextWindowK: 32, maxTokens: 512});
  let requests = 0;
  const result = await source.modelRuntime.completeSimple(source.model, {
    tools: [catalog], messages: [{role: 'user', content: 'Check the catalogue.', timestamp: 0}],
  }, {maxTokens: 64, fetch: async (input, init) => {
    requests++;
    const body = await new Request(input, init).json();
    assert.deepEqual(body.tools[0].input_schema.oneOf, catalog.parameters.oneOf);
    return Response.json({type: 'error', error: {type: 'invalid_request_error',
      message: 'input_schema does not support oneOf at the top level'}}, {status: 400});
  }});
  assert.equal(requests, 1);
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage ?? '', /input_schema does not support oneOf/);
});
