// Plan 270 Task 7: the `@arnilo/prism-hosts/channels/teams` entry. It is not re-exported from `./channels`, so only a
// host that uses Teams loads it.
export type { ChannelSecretSource } from "../secret-ref.js";
export type { ChannelConnectionHandle } from "../types.js";
export { parseTeamsActivity, type TeamsParseOptions } from "./activity.js";
export { createTeamsAdapter, type TeamsAdapter, type TeamsAdapterOptions } from "./adapter.js";
export { connectTeams, type TeamsConnectOptions } from "./connect.js";
