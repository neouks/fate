/** Decode complete JSON containers only where the declared type requires one.
 * Some compatible providers double-encode nested arguments. PI's coercion wraps
 * an encoded array in another array instead of decoding it. Never salvage JSON,
 * infer missing fields, convert free text, or remove unknown properties here. */
export function normalizeToolArguments(input: unknown, schema: Record<string, unknown>): unknown {
  let visited = 0, decodedBytes = 0;
  const visit = (value: unknown, rule: unknown, path: string, depth: number): unknown => {
    if (++visited > 20_000 || depth > 32) throw new Error('工具参数结构过大；请缩小本次提交。');
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return value;
    const s = rule as Record<string, unknown>;
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const containers = types.filter(type => type === 'array' || type === 'object');
    if (typeof value === 'string' && containers.length && !types.includes('string')) {
      decodedBytes += Buffer.byteLength(value, 'utf8');
      if (decodedBytes > 1024 * 1024) throw new Error('JSON 工具参数超过解码上限；请缩小本次提交。');
      let parsed: unknown;
      try { parsed = JSON.parse(value); }
      catch { throw new Error(`${path} 必须是 ${containers.join('/')}，收到不完整或无效的 JSON 字符串；本次未执行，请提供完整结构。`); }
      const type = Array.isArray(parsed) ? 'array' : parsed && typeof parsed === 'object' ? 'object' : undefined;
      if (!containers.includes(type)) throw new Error(`${path} 必须是 ${containers.join('/')}，不能用标量代替。`);
      value = parsed;
    }
    if (Array.isArray(value) && types.includes('array'))
      return value.map((item, index) => visit(item, Array.isArray(s.items) ? s.items[index] : s.items, `${path}[${index}]`, depth + 1));
    if (value && typeof value === 'object' && !Array.isArray(value) && types.includes('object')) {
      const properties = s.properties as Record<string, unknown> | undefined;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
        visit(item, properties && Object.hasOwn(properties, key) ? properties[key] : s.additionalProperties, `${path}.${key}`, depth + 1)]));
    }
    return value;
  };
  return visit(input, schema, 'arguments', 0);
}
