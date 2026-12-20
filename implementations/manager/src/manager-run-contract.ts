// The workflow-run family (SPEC 14.3): the manager hosts a run's driver. Inputs are closed; the
// program SOURCE travels inline (a run's program is recorded beside it, so no host ever needs a
// path), and `answer`'s value is an open payload because the checkpoint's own schema is the
// program's, not this door's. A started run is recorded under THIS endpoint (the record's endpoint
// is the one hosting the driver), so `run-start` takes no endpoint; the reads and `answer` take an
// optional one because a run driven elsewhere (`cotal run --local`) may sit under another name.
export const RUN_START_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["source"],
  properties: {
    source: { type: "string", minLength: 1 },
    file: { type: "string", minLength: 1 },
    timeout: { type: "string", minLength: 1 },
  },
} as const;
export const RUN_RESUME_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId"],
  properties: { runId: { type: "string", minLength: 1 }, timeout: { type: "string", minLength: 1 } },
} as const;
export const RUN_SUBMISSION_INPUT_SCHEMA = { type: "object", additionalProperties: false, required: ["submissionId"],
  properties: { submissionId: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" } } } as const;
export const RUN_SUBMISSION_OUTPUT_SCHEMA = { type: "object", additionalProperties: false,
  required: ["submissionId", "state", "instanceId", "processEpoch"], properties: {
    submissionId: { type: "string" }, state: { type: "string", enum: ["unbound", "binding-only", "admitted", "activated", "indeterminate"] },
    instanceId: { type: "string" }, processEpoch: { type: "integer", minimum: 0 }, runId: { type: "string" },
    fingerprint: { type: "string" }, callbackDeadline: { type: "integer", minimum: 1 }, reason: { type: "string" },
  } } as const;
export const RUN_CANCEL_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId", "reason"],
  properties: { runId: { type: "string", minLength: 1 }, reason: { type: "string", minLength: 1, maxLength: 512 } },
} as const;
export const RUN_CANCEL_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId", "duplicate", "authority", "observed"],
  properties: {
    runId: { type: "string" }, duplicate: { type: ["boolean", "null"] },
    authority: { enum: ["original", "owner-interactive", "admin"] },
    revocation: { type: "object", additionalProperties: false, required: ["by", "reason", "revokedAt"],
      properties: { by: { type: "string" }, reason: { type: "string" }, revokedAt: { type: "integer" } } },
    observed: { type: "object", additionalProperties: false, required: ["processEpoch", "phase"], properties: {
      processEpoch: { type: "integer", minimum: 0 },
      phase: { enum: ["terminal", "launch-abandoned", "stop-requested", "stopped", "not-driven-here"] },
      recordedState: { enum: ["running", "released", "completed", "failed"] },
      runEpoch: { type: "integer", minimum: 0 }, fencingToken: { type: "integer", minimum: 0 }, holder: { type: "string" },
      driveOutcome: { anyOf: [
        { type: "object", additionalProperties: false, required: ["status", "steps"], properties: {
          status: { const: "completed" }, steps: { type: "integer", minimum: 0 }, value: {},
        } },
        { type: "object", additionalProperties: false, required: ["status", "reason"], properties: {
          status: { const: "released" }, reason: { type: "object", additionalProperties: false, required: ["name", "message"],
            properties: { name: { type: "string" }, message: { type: "string" } } },
        } },
        { type: "object", additionalProperties: false, required: ["status", "error"], properties: {
          status: { const: "failed" }, error: { type: "object", additionalProperties: false, required: ["name", "message"],
            properties: { name: { type: "string" }, message: { type: "string" }, code: { type: "string" } } },
        } },
      ] },
    } },
  },
} as const;
const RUN_ID_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId"],
  properties: { runId: { type: "string", minLength: 1 }, endpoint: { type: "string", minLength: 1 } },
} as const;
/** With `journal`, the reply holds the journal rows from `offset` that fit in one reply. With
 *  `outline`, it also holds the recorded program's outline. */
export const RUN_STATUS_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId"],
  properties: {
    ...RUN_ID_INPUT_SCHEMA.properties,
    journal: { type: "object", additionalProperties: false, required: ["offset"], properties: { offset: { type: "integer", minimum: 0 } } },
    outline: { type: "boolean" },
  },
} as const;
export const RUN_ID_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId"],
  properties: { runId: { type: "string" } },
} as const;
export const RUN_PS_INPUT_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    endpoint: { type: "string", minLength: 1 },
    page: {
      type: "object", additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 16 },
        cursor: { type: "string", minLength: 1, maxLength: 3072, pattern: "^[A-Za-z0-9_-]+$" },
      },
    },
  },
} as const;
const RUN_ROW_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId", "endpoint"],
  properties: {
    runId: { type: "string" },
    endpoint: { type: "string" },
    state: { type: "string", enum: ["running", "released", "completed", "failed"] },
    holder: { type: "string" },
    epoch: { type: "integer", minimum: 0 },
    journalHigh: { type: "integer", minimum: -1 },
    failure: {
      type: "object", additionalProperties: false, required: ["message"],
      properties: { code: { type: "string", pattern: "^L[0-9]{4}$" }, message: { type: "string" } },
    },
    startedAt: { type: "number" },
    programHash: { type: "string" },
    forkedFrom: {
      type: "object", additionalProperties: false, required: ["run", "step"],
      properties: { run: { type: "string" }, step: { type: "string" } },
    },
    revoked: {
      type: "object", additionalProperties: false, required: ["by", "reason"],
      properties: { by: { type: "string" }, reason: { type: "string" } },
    },
    revocationUnreadable: { type: "string" },
    // The admission record's `caller` and nothing else of it: closed here so no other admitted
    // member can ride out on a read.
    startedBy: {
      type: "object", additionalProperties: false, required: ["owner", "actor", "uid"],
      properties: { owner: { type: "string" }, actor: { type: "string" }, uid: { type: "string" }, generation: { type: "string" } },
    },
  },
} as const;
const RUN_PAGE_STATUS_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["v", "observedSpecRevision", "state", "holder", "epoch", "fencingToken", "journalHigh", "at", "statusRevision", "staleProjection"],
  properties: {
    v: { const: 1 }, observedSpecRevision: { type: "integer", minimum: 0 },
    state: { type: "string", enum: ["running", "released", "completed", "failed"] },
    holder: { type: "string" }, epoch: { type: "integer", minimum: 0 }, fencingToken: { type: "integer", minimum: 0 },
    journalHigh: { type: "integer", minimum: -1 }, at: { type: "number", minimum: 0 },
    statusRevision: { type: "integer", minimum: 1 }, staleProjection: { type: "boolean" },
  },
} as const;
const RUN_PAGE_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["v", "semantics", "space", "endpointFilter", "responder", "cutSeq", "nextSeq", "items", "endObserved", "stopReason", "storageReads"],
  properties: {
    v: { const: 1 }, semantics: { const: "diagnostic" }, space: { type: "string" },
    endpointFilter: { anyOf: [{ type: "null" }, { type: "string", minLength: 1, maxLength: 64 }] },
    responder: {
      type: "object", additionalProperties: false, required: ["instanceId", "epoch"],
      properties: { instanceId: { type: "string", pattern: "^[a-z0-9]{26,32}$" }, epoch: { type: "integer", minimum: 0 } },
    },
    cutSeq: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
    nextSeq: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    items: {
      type: "array", maxItems: 16,
      items: {
        type: "object", additionalProperties: false,
        required: ["endpoint", "runId", "specRevision", "startedAt", "observedAt", "status", "revocation"],
        properties: {
          endpoint: { type: "string", minLength: 1, maxLength: 64 },
          runId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
          specRevision: { type: "integer", minimum: 1 }, startedAt: { type: "number", minimum: 0 }, observedAt: { type: "number", minimum: 0 },
          status: { anyOf: [{ type: "null" }, RUN_PAGE_STATUS_SCHEMA] }, revocation: { enum: ["present", "not-observed"] },
          // The same closed shape the full listing's row carries, under the same rule.
          startedBy: RUN_ROW_SCHEMA.properties.startedBy,
        },
      },
    },
    nextCursor: { type: "string", minLength: 1, maxLength: 3072, pattern: "^[A-Za-z0-9_-]+$" },
    endObserved: { type: "boolean" }, stopReason: { enum: ["end", "rows", "bytes", "read-budget"] },
    storageReads: { type: "integer", minimum: 0, maximum: 64 },
  },
} as const;
export const RUN_PS_OUTPUT_SCHEMA = { anyOf: [{ type: "array", items: RUN_ROW_SCHEMA }, RUN_PAGE_SCHEMA] } as const;
export const RUN_STATUS_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId", "endpoint", "spec", "journal"],
  properties: {
    runId: { type: "string" },
    endpoint: { type: "string" },
    revoked: RUN_ROW_SCHEMA.properties.revoked,
    revocationUnreadable: RUN_ROW_SCHEMA.properties.revocationUnreadable,
    programHash: RUN_ROW_SCHEMA.properties.programHash,
    programUnreadable: { type: "string" },
    startedBy: RUN_ROW_SCHEMA.properties.startedBy,
    // The language's own outline rows, opaque here as the record halves below are.
    outline: { type: "array", items: { type: "object" } },
    outlineUnreadable: { type: "string" },
    // The record halves are core's own closed shapes; they ride here as the values the store holds.
    spec: { type: "object" },
    status: { type: "object" },
    journal: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["n", "kind"],
        properties: {
          n: { type: "integer", minimum: 0 },
          kind: { type: "string", enum: ["activation", "step"] },
          holder: { type: "string" },
          epoch: { type: "integer", minimum: 0 },
          replayedTo: { type: "integer", minimum: 0 },
          step: { type: "string" },
          effect: { type: "string" },
          name: { type: "string" },
          state: { type: "string", enum: ["pending", "settled"] },
          outcome: { type: "string" },
          status: { type: "string" },
          errorCode: { type: "string" },
          errorMessage: { type: "string" },
          startedAt: { type: "number" },
          endedAt: { type: "number" },
          winner: { type: "string" },
          agents: { type: "array", items: { type: "string" } },
          lostRace: { type: "string" },
          asks: { type: "string" },
          schema: {},
          addressee: { type: "string" },
          deadlineAt: { type: "number" },
          onExpiry: { type: "string" },
          answer: {
            type: "object", additionalProperties: false, required: ["answerId"],
            properties: {
              answerId: { type: "string" },
              value: {},
              by: { type: "string" },
              artifact: { type: "string" },
              at: { type: "number" },
            },
          },
          amendments: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["answerId", "supersedes", "by", "at"],
              properties: {
                answerId: { type: "string" },
                supersedes: { type: "string" },
                value: {},
                by: { type: "string" },
                artifact: { type: "string" },
                at: { type: "number" },
              },
            },
          },
        },
      },
    },
    journalTotal: { type: "integer", minimum: 0 },
  },
} as const;
/** No `by`: the answerer is the caller as the manager knows them, decided from the authenticated
 *  principal at the serve layer (SPEC 14.5), so a request cannot name someone else. `amend` files a
 *  later answer beside a SETTLED pause's accepted one instead of answering an open pause. */
export const RUN_ANSWER_INPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["runId", "stepKey"],
  properties: {
    runId: { type: "string", minLength: 1 },
    endpoint: { type: "string", minLength: 1 },
    stepKey: { type: "string", minLength: 1 },
    value: {},
    artifact: { type: "string", minLength: 1 },
    amend: { type: "boolean" },
  },
} as const;
/** An answer names its `settle`; an amendment names the accepted answer it `supersedes` and
 *  presents nothing. */
export const RUN_ANSWER_OUTPUT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["token", "answerId"],
  properties: { token: { type: "string" }, answerId: { type: "string" }, settle: { type: "object" }, supersedes: { type: "string" } },
} as const;
