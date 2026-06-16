const nodeSchema = {
  type: "object",
  required: ["id", "goal", "dependsOn", "interfaces", "route", "acceptance"],
  properties: {
    id: { type: "string", minLength: 1 },
    goal: { type: "string", minLength: 1 },
    dependsOn: { type: "array", items: { type: "string" } },
    estimatedComplexity: { type: "string", enum: ["low", "medium", "high"] },
    interfaces: { type: "array", items: { type: "string" } },
    route: { type: "array", items: { type: "string" } },
    acceptance: { type: "array", items: { type: "string" } }
  },
  additionalProperties: true
};

export const toolSchemas = {
  "moa.health": {
    type: "object",
    properties: {},
    additionalProperties: false
  },
  "moa.plan": {
    type: "object",
    required: ["goal", "scope"],
    properties: {
      goal: { type: "string", minLength: 1 },
      scope: { type: "string", enum: ["project", "node"] },
      node: {
        type: "object",
        properties: {
          id: { type: "string" },
          goal: { type: "string" },
          interfaces: { type: "array", items: { type: "string" } },
          route: { type: "array", items: { type: "string" } },
          acceptance: { type: "array", items: { type: "string" } }
        },
        additionalProperties: true
      },
      context: {
        type: "object",
        properties: {
          repoRoot: { type: "string" },
          notes: { type: "string" },
          contextFiles: { type: "array", items: { type: "string", minLength: 1 } }
        },
        additionalProperties: true
      }
    },
    additionalProperties: false
  },
  "moa.implement": {
    type: "object",
    required: ["repoRoot", "planSummary", "node"],
    properties: {
      repoRoot: { type: "string", minLength: 1 },
      baseRef: { type: "string" },
      dependencyPatchRefs: { type: "array", items: { type: "string", minLength: 1 } },
      planSummary: { type: "string", minLength: 1 },
      node: nodeSchema,
      timeoutMs: { type: "integer", minimum: 1 }
    },
    additionalProperties: false
  },
  "moa.apply": {
    type: "object",
    required: ["repoRoot"],
    properties: {
      repoRoot: { type: "string", minLength: 1 },
      patchRef: { type: "string", minLength: 1 },
      runId: { type: "string", minLength: 1 },
      rollbackRef: { type: "string", minLength: 1 },
      nodes: { type: "array", items: { type: "string", minLength: 1 } },
      confirm: { type: "boolean", default: false }
    },
    additionalProperties: false
  },
  "moa.taskStatus": {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
      runId: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  },
  "moa.listRuns": {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1 },
      project: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  },
  "moa.retryNode": {
    type: "object",
    required: ["runId", "nodeId"],
    properties: {
      runId: { type: "string", minLength: 1 },
      nodeId: { type: "string", minLength: 1 }
    },
    additionalProperties: false
  },
  "moa.cleanup": {
    type: "object",
    properties: {},
    additionalProperties: false
  },
  "moa.run": {
    type: "object",
    properties: {
      repoRoot: { type: "string", minLength: 1 },
      goal: { type: "string", minLength: 1 },
      planId: { type: "string", minLength: 1 },
      contextFiles: { type: "array", items: { type: "string", minLength: 1 } },
      autoApply: { type: "boolean", default: false }
    },
    additionalProperties: false
  }
};

export const plannerOutputSchema = {
  type: "object",
  required: ["summary", "architecture", "nodes", "risks", "validation"],
  properties: {
    summary: { type: "string" },
    architecture: { type: "array", items: { type: "string" } },
    suggestedOrder: { type: "array", items: { type: "string" } },
    nodes: { type: "array", items: nodeSchema },
    risks: { type: "array", items: { type: "string" } },
    validation: { type: "array", items: { type: "string" } }
  },
  additionalProperties: true
};

export function validateToolInput(toolName, value) {
  const schema = toolSchemas[toolName];
  if (!schema) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  validateAgainstSchema(schema, value, toolName);
  if (toolName === "moa.apply" && !value.patchRef && !value.runId && !value.rollbackRef) {
    throw new Error("moa.apply.patchRef, moa.apply.runId, or moa.apply.rollbackRef is required");
  }
  if (toolName === "moa.taskStatus" && !value.taskId && !value.runId) {
    throw new Error("moa.taskStatus.taskId or moa.taskStatus.runId is required");
  }
  if (toolName === "moa.run" && !value.planId && (!value.repoRoot || !value.goal)) {
    throw new Error("moa.run requires repoRoot and goal, or a persisted planId");
  }
  return value ?? {};
}

export function validatePlannerOutput(value) {
  validateAgainstSchema(plannerOutputSchema, value, "plannerOutput");
  return value;
}

function validateAgainstSchema(schema, value, path) {
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${path} must be an object`);
    }
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) {
        throw new Error(`${path}.${key} is required`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!schema.properties || !Object.hasOwn(schema.properties, key)) {
          throw new Error(`${path}.${key} is not allowed`);
        }
      }
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (value[key] !== undefined) {
        validateAgainstSchema(childSchema, value[key], `${path}.${key}`);
      }
    }
    return;
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      throw new Error(`${path} must be an array`);
    }
    value.forEach((item, index) => validateAgainstSchema(schema.items ?? {}, item, `${path}[${index}]`));
    return;
  }

  if (schema.type === "string") {
    if (typeof value !== "string") {
      throw new Error(`${path} must be a string`);
    }
    if (schema.minLength && value.length < schema.minLength) {
      throw new Error(`${path} must not be empty`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      throw new Error(`${path} must be one of: ${schema.enum.join(", ")}`);
    }
    return;
  }

  if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      throw new Error(`${path} must be a boolean`);
    }
    return;
  }

  if (schema.type === "integer") {
    if (!Number.isInteger(value)) {
      throw new Error(`${path} must be an integer`);
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new Error(`${path} must be >= ${schema.minimum}`);
    }
  }
}
