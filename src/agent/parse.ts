export interface ToolCallAction {
  type: "tool_call";
  tool: string;
  args: Record<string, unknown>;
  thought: string;
}

export interface FinalAction {
  type: "final";
  thought?: string;
  diagnosis?: string;
  index_sql?: string;
  speedup_note?: string;
  [key: string]: unknown;
}

export type AgentAction = ToolCallAction | FinalAction;

/**
 * Extract the first balanced JSON object from a model reply that may include
 * markdown fences or narration around the JSON.
 */
export function extractJsonObject(text: string): unknown | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function parseAgentAction(text: string): AgentAction | null {
  const obj = extractJsonObject(text);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (rec.type === "tool_call" && typeof rec.tool === "string" && rec.tool.length > 0) {
    const args = rec.args && typeof rec.args === "object" && !Array.isArray(rec.args) ? (rec.args as Record<string, unknown>) : {};
    return {
      type: "tool_call",
      tool: rec.tool,
      args,
      thought: typeof rec.thought === "string" ? rec.thought : "",
    };
  }
  if (rec.type === "final") {
    return {
      ...rec,
      type: "final",
      thought: typeof rec.thought === "string" ? rec.thought : undefined,
      diagnosis: typeof rec.diagnosis === "string" ? rec.diagnosis : undefined,
      index_sql: typeof rec.index_sql === "string" ? rec.index_sql : undefined,
      speedup_note: typeof rec.speedup_note === "string" ? rec.speedup_note : undefined,
    };
  }
  return null;
}

export function stableArgsKey(args: Record<string, unknown>): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, normalize(v)])
      );
    }
    return value;
  };
  return JSON.stringify(normalize(args));
}
