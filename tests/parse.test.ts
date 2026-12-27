import { describe, expect, it } from "vitest";
import { extractJsonObject, parseAgentAction, stableArgsKey } from "../src/agent/parse.js";

describe("extractJsonObject", () => {
  it("parses a plain JSON object", () => {
    expect(extractJsonObject('{"type":"final","diagnosis":"missing index"}')).toEqual({
      type: "final",
      diagnosis: "missing index",
    });
  });

  it("parses JSON wrapped in markdown fences and prose", () => {
    const reply = [
      "Here is my next action:",
      "```json",
      '{"type":"tool_call","tool":"get_query_plan","args":{"sql":"SELECT 1"},"thought":"Inspect the plan."}',
      "```",
      "Waiting for the tool result.",
    ].join("\n");
    expect(extractJsonObject(reply)).toEqual({
      type: "tool_call",
      tool: "get_query_plan",
      args: { sql: "SELECT 1" },
      thought: "Inspect the plan.",
    });
  });

  it("strips a bare fence, an uppercase language tag, and whitespace around the fence", () => {
    expect(extractJsonObject("```\n{\"ok\":true}\n```")).toEqual({ ok: true });
    expect(extractJsonObject("  ```JSON  \n{\"ok\":true}\n```  ")).toEqual({ ok: true });
    expect(extractJsonObject("```json\n{\"ok\":true}\n```\nThe plan uses the new index.")).toEqual({ ok: true });
  });

  it("handles JSON in fences with no closing fence and prose after it", () => {
    expect(extractJsonObject('Action:\n```json\n{"ok":true} and some trailing words')).toEqual({ ok: true });
  });

  // Braces inside strings must not move the nesting depth.
  it("handles nested braces and escaped quotes inside JSON strings", () => {
    const raw = String.raw`{"type":"final","thought":"t","diagnosis":"He said \"use an index {status}\" and closed } nicely","index_sql":"CREATE INDEX idx ON orders(status)","speedup_note":"12ms -> 0.4ms"}`;
    expect(extractJsonObject(raw)).toEqual({
      type: "final",
      thought: "t",
      diagnosis: 'He said "use an index {status}" and closed } nicely',
      index_sql: "CREATE INDEX idx ON orders(status)",
      speedup_note: "12ms -> 0.4ms",
    });
  });

  it("handles deeply nested objects and brackets inside strings", () => {
    const raw = String.raw`{"a":"}{","b":"{{","c":{"d":[{"e":"}"},[1,2,3]],"f":{"g":"\"quoted\""}},"h":1}`;
    expect(extractJsonObject(raw)).toEqual({
      a: "}{",
      b: "{{",
      c: { d: [{ e: "}" }, [1, 2, 3]], f: { g: '"quoted"' } },
      h: 1,
    });
  });

  // An escaped backslash must not swallow the closing quote of the string.
  it("handles a string ending in an escaped backslash followed by more braces", () => {
    const raw = String.raw`{"a":"ends with backslash \\","b":"brace } inside","c":{"d":2}}`;
    expect(extractJsonObject(raw)).toEqual({
      a: "ends with backslash \\",
      b: "brace } inside",
      c: { d: 2 },
    });
  });

  it("stops at the first complete top-level object", () => {
    expect(extractJsonObject('{"first":1}{"second":2}')).toEqual({ first: 1 });
    expect(extractJsonObject('prefix {"first":{"nested":[1,2,{"deep":true}]}} middle {"second":2} suffix')).toEqual({
      first: { nested: [1, 2, { deep: true }] },
    });
    expect(extractJsonObject('{"a":"}{"}{"b":2}')).toEqual({ a: "}{" });
    expect(extractJsonObject('{"a":1} and then stray text with } and {')).toEqual({ a: 1 });
    expect(extractJsonObject('{"a":1}}')).toEqual({ a: 1 });
  });

  it("keeps trailing text after the closing brace out of the result", () => {
    const reply = '{"type":"final","diagnosis":"Add a composite index."}\n\nThat is my recommendation: do it now.';
    expect(extractJsonObject(reply)).toEqual({ type: "final", diagnosis: "Add a composite index." });
  });

  it("handles multiline JSON with real newlines between tokens and escaped newlines in strings", () => {
    const raw = [
      "{",
      '  "type": "final",',
      '  "diagnosis": "line one\\nline two",',
      '  "index_sql": "CREATE INDEX idx\\nON orders(status)"',
      "}",
    ].join("\n");
    expect(extractJsonObject(raw)).toEqual({
      type: "final",
      diagnosis: "line one\nline two",
      index_sql: "CREATE INDEX idx\nON orders(status)",
    });
  });

  it("handles unicode literals, escaped unicode, emoji, and unicode prose around the JSON", () => {
    const raw = 'แนวทางถัดไป:\n{"type":"final","diagnosis":"caf\\u00e9 \\ud83d\\ude80 — ลูกค้าในภูมิภาค EU ถูกกรองด้วยดัชนี {region}","speedup_note":"เร็วขึ้น 3 เท่า"}\nจบ';
    expect(extractJsonObject(raw)).toEqual({
      type: "final",
      diagnosis: "café 🚀 — ลูกค้าในภูมิภาค EU ถูกกรองด้วยดัชนี {region}",
      speedup_note: "เร็วขึ้น 3 เท่า",
    });
  });

  it.each([
    ["empty text", ""],
    ["whitespace only", "   \n\t "],
    ["plain prose", "I could not find a slow query."],
    ["only a stray closing brace", "nothing to see } here"],
    ["an array of numbers", "[1, 2, 3]"],
    ["an array of strings", '["a", "b"]'],
    ["JSON null", "null"],
    ["JSON true", "true"],
    ["JSON false", "false"],
    ["a JSON number", "42"],
    ["a JSON string", '"just a string"'],
  ])("returns null for %s", (_label, text) => {
    expect(extractJsonObject(text)).toBeNull();
  });

  it.each([
    ["an object that is never closed", '{"type":"final","diagnosis":"cut off"'],
    ["a nested object that is never closed", '{"a":{"b":1}'],
    ["a lone opening brace", "{"],
    ["a string that is never closed", '{"a":"unterminated}'],
  ])("returns null for %s", (_label, text) => {
    expect(extractJsonObject(text)).toBeNull();
  });

  it.each([
    ["unquoted keys", "{a: 1}"],
    ["single-quoted keys", "{'a': 1}"],
    ["a trailing comma", '{"a": 1,}'],
    ["a JavaScript undefined value", '{"a": undefined}'],
    ["free text between braces", "{not json}"],
    ["a JSON comment", '{"a": 1 /* comment */}'],
  ])("returns null when balanced braces contain invalid JSON (%s)", (_label, text) => {
    expect(extractJsonObject(text)).toBeNull();
  });
});

describe("extractJsonObject wrapper matrix", () => {
  const payloads: Record<string, unknown>[] = [
    { type: "final", diagnosis: "plain diagnosis" },
    {
      type: "final",
      diagnosis: 'braces { } and a stray } and escaped "quotes"',
      index_sql: "CREATE INDEX idx_orders_status_created ON orders(status, created_at)",
      speedup_note: "0.42 ms -> 0.08 ms",
    },
    {
      type: "final",
      thought: "ตรวจสอบแผนก่อนสร้างดัชนี",
      diagnosis: "path C:\\tmp\\ and {json: true}\nsecond line 🚀",
    },
    {
      type: "tool_call",
      tool: "benchmark_query",
      args: { sql: "SELECT 1", runs: 3, meta: { nested: { deeper: "{x}" } } },
      thought: "measure first",
    },
  ];

  const wrappers: { name: string; wrap: (json: string) => string }[] = [
    { name: "bare", wrap: (json) => json },
    { name: "surrounding prose", wrap: (json) => `Sure, here is the next action:\n${json}\nLet me know if you need more.` },
    { name: "json fences", wrap: (json) => `\`\`\`json\n${json}\n\`\`\`` },
    { name: "uppercase fences with prose", wrap: (json) => `Action:\n\`\`\`JSON\n${json}\n\`\`\`\nEnd of reply.` },
    { name: "extra text and a second object after", wrap: (json) => `Result: ${json} trailing {"ignored": true}` },
    {
      name: "pretty-printed multiline JSON in fences",
      wrap: (json) => `\`\`\`json\n${JSON.stringify(JSON.parse(json), null, 2)}\n\`\`\``,
    },
  ];

  for (const payload of payloads) {
    const label = `${String(payload.type)} payload (${Object.keys(payload).join(", ")})`;
    for (const wrapper of wrappers) {
      it(`recovers a ${label} wrapped as ${wrapper.name}`, () => {
        expect(extractJsonObject(wrapper.wrap(JSON.stringify(payload)))).toEqual(payload);
      });
    }
  }
});

describe("parseAgentAction", () => {
  it("parses a plain tool_call and keeps tool, args, and thought", () => {
    const reply =
      '{"type":"tool_call","tool":"get_query_plan","args":{"sql":"SELECT * FROM orders"},"thought":"Look at the real plan."}';
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "tool_call",
      tool: "get_query_plan",
      args: { sql: "SELECT * FROM orders" },
      thought: "Look at the real plan.",
    });
  });

  it("parses a tool_call wrapped in prose and markdown fences", () => {
    const reply =
      'I will inspect the schema first.\n```json\n{"type":"tool_call","tool":"describe_table","args":{"table":"orders"},"thought":"Check columns and indexes."}\n```';
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "tool_call",
      tool: "describe_table",
      args: { table: "orders" },
      thought: "Check columns and indexes.",
    });
  });

  it.each([
    ["args missing", '{"type":"tool_call","tool":"list_tables"}'],
    ["args null", '{"type":"tool_call","tool":"list_tables","args":null}'],
    ["args an array", '{"type":"tool_call","tool":"list_tables","args":[1,2]}'],
    ["args a string", '{"type":"tool_call","tool":"list_tables","args":"table=orders"}'],
    ["args a number", '{"type":"tool_call","tool":"list_tables","args":42}'],
  ])("defaults args to an empty object when %s", (_label, reply) => {
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "tool_call",
      tool: "list_tables",
      args: {},
      thought: "",
    });
  });

  it.each([
    ["thought missing", '{"type":"tool_call","tool":"list_tables","args":{}}'],
    ["thought null", '{"type":"tool_call","tool":"list_tables","args":{},"thought":null}'],
    ["thought a number", '{"type":"tool_call","tool":"list_tables","args":{},"thought":7}'],
    ["thought an object", '{"type":"tool_call","tool":"list_tables","args":{},"thought":{"text":"hm"}}'],
  ])("defaults thought to an empty string when %s", (_label, reply) => {
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "tool_call",
      tool: "list_tables",
      args: {},
      thought: "",
    });
  });

  it("keeps nested args values intact", () => {
    const reply = JSON.stringify({
      type: "tool_call",
      tool: "benchmark_query",
      args: { sql: "SELECT 1", runs: 0, options: { nested: [1, "two", null, { deep: true }] } },
      thought: "Benchmark with explicit options.",
    });
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "tool_call",
      tool: "benchmark_query",
      args: { sql: "SELECT 1", runs: 0, options: { nested: [1, "two", null, { deep: true }] } },
      thought: "Benchmark with explicit options.",
    });
  });

  it("drops unknown extra keys on tool_call actions", () => {
    const reply = '{"type":"tool_call","tool":"list_tables","args":{},"thought":"t","confidence":0.9}';
    expect(parseAgentAction(reply)).toStrictEqual({ type: "tool_call", tool: "list_tables", args: {}, thought: "t" });
  });

  it.each([
    ["an empty tool name", '{"type":"tool_call","tool":"","args":{},"thought":"t"}'],
    ["a missing tool name", '{"type":"tool_call","args":{},"thought":"t"}'],
    ["a null tool name", '{"type":"tool_call","tool":null,"args":{}}'],
    ["a numeric tool name", '{"type":"tool_call","tool":42,"args":{}}'],
    ["an object tool name", '{"type":"tool_call","tool":{"name":"list_tables"},"args":{}}'],
  ])("rejects a tool_call with %s", (_label, reply) => {
    expect(parseAgentAction(reply)).toBeNull();
  });

  it("parses a final action and preserves diagnosis, index_sql, and speedup_note", () => {
    const payload = {
      type: "final",
      thought: "A composite index covers the filter and the join.",
      diagnosis: "The planner scans every order because no index covers status and created_at together.",
      index_sql: "CREATE INDEX idx_orders_status_created ON orders(status, created_at);",
      speedup_note: "Median dropped from 412.7 ms to 1.9 ms.",
    };
    const reply = `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n\nThis removes the full scan.`;
    expect(parseAgentAction(reply)).toStrictEqual(payload);
  });

  it("preserves empty-string final fields as strings", () => {
    const reply = '{"type":"final","thought":"","diagnosis":"","index_sql":"","speedup_note":""}';
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "final",
      thought: "",
      diagnosis: "",
      index_sql: "",
      speedup_note: "",
    });
  });

  it("sets missing final fields to undefined", () => {
    expect(parseAgentAction('{"type":"final","diagnosis":"Only a diagnosis."}')).toStrictEqual({
      type: "final",
      thought: undefined,
      diagnosis: "Only a diagnosis.",
      index_sql: undefined,
      speedup_note: undefined,
    });
  });

  it.each([
    ["thought", '{"type":"final","diagnosis":"d","thought":7}'],
    ["diagnosis", '{"type":"final","diagnosis":{"text":"d"}}'],
    ["index_sql", '{"type":"final","diagnosis":"d","index_sql":["CREATE INDEX x ON orders(status)"]}'],
    ["speedup_note", '{"type":"final","diagnosis":"d","speedup_note":true}'],
  ])("drops a non-string %s on final actions", (field, reply) => {
    const action = parseAgentAction(reply);
    expect(action?.type).toBe("final");
    expect((action as Record<string, unknown>)[field]).toBeUndefined();
  });

  it("keeps extra fields on final actions", () => {
    const reply = JSON.stringify({
      type: "final",
      diagnosis: "Done.",
      confidence: 0.93,
      evidence: ["bench:before", "bench:after"],
      nested: { a: 1 },
    });
    expect(parseAgentAction(reply)).toStrictEqual({
      type: "final",
      diagnosis: "Done.",
      confidence: 0.93,
      evidence: ["bench:before", "bench:after"],
      nested: { a: 1 },
      thought: undefined,
      index_sql: undefined,
      speedup_note: undefined,
    });
  });

  it("accepts a final action followed by trailing prose", () => {
    expect(parseAgentAction('{"type":"final","diagnosis":"Add a composite index."} — end of reply')).toStrictEqual({
      type: "final",
      thought: undefined,
      diagnosis: "Add a composite index.",
      index_sql: undefined,
      speedup_note: undefined,
    });
  });

  it.each([
    ["an empty object", "{}"],
    ["an unknown type", '{"type":"plan","diagnosis":"d"}'],
    ["an uppercase type", '{"type":"FINAL","diagnosis":"d"}'],
    ["a padded type", '{"type":"final ","diagnosis":"d"}'],
    ["a missing type", '{"tool":"list_tables","args":{}}'],
    ["free text", "I think you should add an index."],
    ["malformed JSON", '{"type":"final",'],
    ["invalid JSON inside braces", "{type: final}"],
  ])("returns null for %s", (_label, reply) => {
    expect(parseAgentAction(reply)).toBeNull();
  });

  it.each([
    ["an array of numbers", "[1, 2, 3]"],
    ["null", "null"],
    ["true", "true"],
    ["a number", "42"],
    ["a JSON string", '"final"'],
    ["empty text", ""],
  ])("returns null for %s", (_label, reply) => {
    expect(parseAgentAction(reply)).toBeNull();
  });
});

describe("stableArgsKey", () => {
  it("serializes an empty object", () => {
    expect(stableArgsKey({})).toBe("{}");
  });

  it("sorts top-level keys so equivalent argument objects produce the same key", () => {
    expect(stableArgsKey({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(stableArgsKey({ b: 2, a: 1 })).toBe(stableArgsKey({ a: 1, b: 2 }));
  });

  it("sorts keys recursively in nested objects", () => {
    const first = { outer: { z: 1, a: { y: 2, b: 3 } }, first: true };
    const second = { first: true, outer: { a: { b: 3, y: 2 }, z: 1 } };
    expect(stableArgsKey(first)).toBe('{"first":true,"outer":{"a":{"b":3,"y":2},"z":1}}');
    expect(stableArgsKey(first)).toBe(stableArgsKey(second));
  });

  it("sorts keys of objects inside arrays without reordering the arrays", () => {
    const key = stableArgsKey({ items: [{ b: 1, a: 2 }, { d: 3, c: 4 }] });
    expect(key).toBe('{"items":[{"a":2,"b":1},{"c":4,"d":3}]}');
    expect(key).toBe(stableArgsKey({ items: [{ a: 2, b: 1 }, { c: 4, d: 3 }] }));
  });

  it("preserves array order, so reordered arrays produce different keys", () => {
    expect(stableArgsKey({ values: [1, 2, 3] })).not.toBe(stableArgsKey({ values: [3, 2, 1] }));
    expect(stableArgsKey({ values: [1, 2, 3] })).toBe('{"values":[1,2,3]}');
    expect(stableArgsKey({ items: [{ id: 1 }, { id: 2 }] })).not.toBe(stableArgsKey({ items: [{ id: 2 }, { id: 1 }] }));
  });

  it("preserves nested array order inside nested arrays", () => {
    expect(stableArgsKey({ matrix: [[2, 1], [3, 4]] })).toBe('{"matrix":[[2,1],[3,4]]}');
    expect(stableArgsKey({ matrix: [[2, 1], [3, 4]] })).not.toBe(stableArgsKey({ matrix: [[1, 2], [3, 4]] }));
  });

  it("keeps primitive value types distinct", () => {
    expect(stableArgsKey({ b: null, a: "x", c: false, d: [true, null] })).toBe('{"a":"x","b":null,"c":false,"d":[true,null]}');
    expect(stableArgsKey({ runs: 5 })).not.toBe(stableArgsKey({ runs: "5" }));
  });

  it("does not mutate deeply frozen input", () => {
    const args = Object.freeze({
      z: Object.freeze([Object.freeze({ b: 1, a: 2 })]),
      a: Object.freeze({ d: 4, c: 3 }),
    });
    expect(stableArgsKey(args)).toBe('{"a":{"c":3,"d":4},"z":[{"a":2,"b":1}]}');
    expect(args.z[0]).toEqual({ b: 1, a: 2 });
  });

  it("is stable across repeated calls", () => {
    const args = { sql: "SELECT 1", runs: 3, meta: { b: [1, { z: 1, y: 2 }], a: null } };
    expect(stableArgsKey(args)).toBe(stableArgsKey(args));
    expect(stableArgsKey(args)).toBe(
      stableArgsKey({ meta: { a: null, b: [1, { y: 2, z: 1 }] }, runs: 3, sql: "SELECT 1" })
    );
  });
});
