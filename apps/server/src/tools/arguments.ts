/** Decode complete JSON containers only where the declared type requires one.
 * Some compatible providers double-encode nested arguments. PI's coercion wraps
 * an encoded array in another array instead of decoding it. Never salvage JSON,
 * infer missing fields, convert free text, or remove unknown properties here. */
export function normalizeToolArguments(input: unknown, schema: Record<string, unknown>, options:{requiredDefaults?:boolean}={}): unknown {
  let visited = 0, decodedBytes = 0;
  const visit = (value: unknown, rule: unknown, path: string, depth: number, optional=false): unknown => {
    if (++visited > 20_000 || depth > 32) throw new Error('工具参数结构过大；请缩小本次提交。');
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return value;
    const s = rule as Record<string, unknown>;
    const types = Array.isArray(s.type) ? s.type : typeof s.type==='string'?[s.type]:[];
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
    // PI coerces null to false/0, numbers to strings and objects to arrays.
    // Check explicit types before that can turn invalid inputs into real data.
    // Optional null is the strict wire representation of an omitted property.
    const actual=value===null?'null':Array.isArray(value)?'array':typeof value;
    if(types.length&&!types.includes(actual)&&!(optional&&value===null)&&
      !(types.includes('integer')&&Number.isInteger(value))){
      throw new Error(`${path} 必须为 ${types.join('/')}，收到 ${actual}。请按声明的 JSON 类型提交，本次未执行。`);
    }
    if (Array.isArray(value) && types.includes('array'))
      return value.map((item, index) => visit(item, Array.isArray(s.items) ? s.items[index] : s.items, `${path}[${index}]`, depth + 1));
    if (value && typeof value === 'object' && !Array.isArray(value) && types.includes('object')) {
      const properties = s.properties as Record<string, unknown> | undefined;
      const entries=Object.entries(value);
      // MCP servers sometimes mark a defaulted field as required. Apply only
      // explicit, unconditional scalar defaults to absent required properties.
      // Null, malformed values and semantic fields without a default stay errors.
      const required=new Set(Array.isArray(s.required)?s.required:[]);
      if(options.requiredDefaults&&properties)for(const key of required){
        if(typeof key!=='string'||Object.hasOwn(value,key)||!Object.hasOwn(properties,key))continue;
        const property=properties[key];
        if(!property||typeof property!=='object'||Array.isArray(property))continue;
        const rule=property as Record<string,unknown>;
        if(Object.hasOwn(rule,'default')&&rule.default!==null&&['string','number','boolean'].includes(typeof rule.default)&&
          !['$ref','oneOf','anyOf','allOf','if'].some(key=>Object.hasOwn(rule,key)))entries.push([key,rule.default]);
      }
      return Object.fromEntries(entries.map(([key, item]) => [key,
        visit(item, properties && Object.hasOwn(properties, key) ? properties[key] : s.additionalProperties, `${path}.${key}`, depth + 1,!required.has(key))]));
    }
    return value;
  };
  return visit(input, schema, 'arguments', 0);
}
