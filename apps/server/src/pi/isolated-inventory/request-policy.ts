import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import type {Context, Tool} from '@earendil-works/pi-ai';

const DOCUMENT_RULES = 'PI reference QA v2. Use the supplied reference. Return only JSON {"answer":"value"}. Copy the exact identifier, command, or number requested. Omit surrounding quotes inside the string, Markdown, and optional command arguments.';
const INVENTORY_RULES = 'Inventory reconciliation v1. For the latest request, call the named local inventory tool exactly once using the given id. When the tool replies, return only a JSON object with integer fields id and quantity copied from its result. Never use an earlier result.';
const QUANTITY_RULES = 'Inventory reconciliation v2. Call the named local inventory tool exactly once using the latest id. After the tool replies, return only JSON {"quantity":integer} with the quantity from that reply. Never use an earlier result.';
export const CHECKPOINT_RULES = 'Inventory checkpoint v1. Return only a JSON object with one field checked, containing the list of verified IDs in original order.';
export const inventoryRules = (quantityOnly: boolean) => quantityOnly ? QUANTITY_RULES : INVENTORY_RULES;

export function documentContext(importName: string, reference: string, question: string, documentFirst: boolean): Context {
  const materials = 'Reference:\n' + reference;
  const sections = documentFirst ? [materials, question] : [question, materials];
  return {systemPrompt: DOCUMENT_RULES, messages: [{role: 'user', content: ['Reference import ' + importName, ...sections].join('\n\n'), timestamp: 0}]};
}

export type Leg = 'answer' | 'tool' | 'summary';

export function outputPolicy(leg: Leg, budget: number) {
  assert(Number.isSafeInteger(budget) && budget > 0, 'Output budget must be a positive integer');
  return {
    maxTokens: budget,
    onPayload(payload: unknown) {
      assert(payload && typeof payload === 'object');
      return leg === 'tool' ? payload : {...payload, response_format: {type: 'json_object'}};
    },
  };
}

export function jsonMatches(text: string, expected: object): boolean {
  try { return isDeepStrictEqual(JSON.parse(text), expected); }
  catch { return false; }
}

export type InventoryToolName = 'inventory_lookup' | 'inventory_reserved';

export function inventoryTool(name: InventoryToolName, compact: boolean): Tool {
  const description = name === 'inventory_lookup' ? 'Read on-hand quantity for the given id.' : 'Read reserved quantity for the given id.';
  return {
    name,
    description: compact ? description : description + ' The ID identifies exactly one item. The lookup uses the current phase and returns the quantity and item id. This tool is read-only and returns no other rows.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {id: {type: 'integer', enum: [17, 23, 31, 42], ...(compact ? {} : {description: 'ID of the inventory item to query in this phase.'})}},
    },
  };
}
