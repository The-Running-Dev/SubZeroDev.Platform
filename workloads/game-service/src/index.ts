/** The workload's module surface — every signature `design/g1/20-contract.md` names for it. */
export { canonicalEncode } from "./canonical.js";
export { loadContract, findRow, statusFor } from "./contract.js";
export { validateRequest, validateResponse } from "./validate.js";
export { compose, writeDeterminismDump } from "./compose.js";
export { readDeterminismDump } from "./dump.js";
export { createDispatcher } from "./dispatch.js";
export { buildHttpSurface } from "./http-surface.js";
export { buildMcpSurface } from "./mcp-surface.js";
export { startWorkload, createProbeSurface, CONTRACT_PATH_VARIABLE } from "./lifecycle.js";
export { verifyHandoff, handoffSettingsFromEnv, authoringSettingsFromEnv, sharedTrust, ASSERTION_HEADER } from "./handoff.js";
export * from "./types.js";
