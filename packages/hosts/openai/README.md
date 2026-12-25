# @arnilo/prism-hosts/openai

Host library that serves one Prism `Agent` to clients of the OpenAI API. A client that can set a base URL (an OpenAI SDK, a chat UI, an evaluation tool) talks to your agent as if it were a model.

## Install

```bash
bun add @arnilo/prism @arnilo/prism-hosts
```

This is a host library, not a native package: import it in the host; do not add it to an agent's manifest or `packages` list. It uses no OpenAI SDK, and importing it opens no socket and starts no timer.

```ts
import { createOpenAIHandler } from "@arnilo/prism-hosts/openai";

const handler = createOpenAIHandler(agent, {
  authorize: async ({ request }) => {
    const user = await findUserByKey(request.headers.get("authorization"));
    return user ? { principal: { kind: "user", id: user.id } } : false;
  },
});
Bun.serve({ port: 8080, hostname: "127.0.0.1", fetch: handler });
```

```bash
curl localhost:8080/v1/chat/completions -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"prism","messages":[{"role":"user","content":"hi"}]}'
```

Runnable, offline: [`examples/openai-endpoint.ts`](../../../examples/openai-endpoint.ts).

## Endpoints

| Endpoint | What it does |
| --- | --- |
| `GET /v1/models` | Lists the ids in `models`. Needs `authorize` too. |
| `POST /v1/chat/completions` | One run in a new session: `session.stream(messages)`. Answers one JSON object, or server-sent events with `stream: true`. |
| `POST /v1/responses` | One run, in a new session or in a stored conversation. See [Responses](#responses). |
| `GET`, `DELETE /v1/responses/{id}` | Reads a stored response, or deletes its conversation. |

Other paths answer 404.

The agent's own tools run on the server, under its own policies, hooks and limits. The client never sees a tool call and cannot supply tools.

### Chat Completions fields

| Field | Handling |
| --- | --- |
| `model` | An id from `models`; anything else answers 404 `model_not_found`. |
| `messages` | See [Roles](#roles). |
| `stream`, `stream_options.include_usage` | Supported. |
| `max_completion_tokens`, `max_tokens` | Set `limits.maxOutputTokens` for the run; they can lower the agent's own limit, never raise it. See below. |
| `response_format` | `text`, or `json_schema` (the kernel's structured output). `json_object` is refused. |
| `temperature`, `top_p` | Checked, then ignored, unless `allowSamplingParams: true`. |
| `user`, `metadata`, `safety_identifier`, `prompt_cache_key`, `prompt_cache_retention`, `service_tier` | Ignored. `user` is never an identity. |
| `n: 1`, `logprobs: false`, `store: false`, a penalty of `0`, any `null` | Accepted as "not set". |
| Anything else, such as `tools`, `tool_choice`, `functions`, `stop`, `seed`, `n > 1` | 400 `unsupported_parameter`, with the field in `param`. |

**The token limit is not OpenAI's.** It counts the output of the whole run, tool rounds included, and is not sent to the provider. It is checked after each model turn, so the turn that crosses it is still billed and still returned in full; then the run stops with `finish_reason: "length"`.

### Roles

| Role | Handling |
| --- | --- |
| `user` | Text, or `text` and `image_url` parts. The last message must be a user message. |
| `assistant` | Text, kept as history. The client writes it, so treat it as the client's claim about what was said. |
| `system`, `developer` | 400 `unsupported_role`. With `allowClientSystem: true` the text goes to the model as a **user** message; it never replaces or joins the agent's own instructions. |
| `tool`, `function` | 400 `unsupported_role`. |

`image_url` must be a base64 `data:` URL of a PNG, JPEG, GIF or WebP image, and the model must declare `image` input. A remote URL is refused, never fetched.

In a Responses request the parts are `input_text` and `input_image`, and the last input item must be a user message.

### Chat Completions answer

- Without `stream`, `content` is the final assistant message. With `stream`, text is sent as the model writes it, so text written before a tool call is included too, separated by a blank line.
- `finish_reason` is `length` when the token limit or the provider's own limit cut the answer, `content_filter` when the provider filtered it or refused to answer, else `stop`. A run that the agent's turn cap or a hook ended also reports `stop`.
- With `json_schema`, `content` is the validated JSON. A streamed request gets it in one piece at the end. An answer that still does not match after the kernel's repair turn is 502 `invalid_output`.
- `usage` is the run's total over all its model turns. It is absent when the provider reports none.
- Images, files and thinking in the agent's answer are not sent.

### Responses

```ts
const handler = createOpenAIHandler(agent, {
  authorize,
  store: true,
  responseIdKey: "env:RESPONSE_ID_KEY", // for example from `openssl rand -hex 32`
});
```

```bash
curl localhost:8080/v1/responses -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"input":"And tomorrow?","previous_response_id":"resp_..."}'
```

| Field | Handling |
| --- | --- |
| `model` | As in Chat Completions. It may be left out when `models` names one model. |
| `input` | A string, or message items with `input_text` and `input_image` parts. An earlier response's `output` messages are accepted as history. |
| `instructions` | 400 `unsupported_role`, unless `allowClientSystem: true`; then it goes to the model as a user message before the input. In a stored conversation it stays part of the history. |
| `store` | **`false` by default, unlike OpenAI.** `true` needs the `store` option. |
| `previous_response_id` | Continues that conversation. It also means `store: true`, so an explicit `store: false` is refused. |
| `max_output_tokens`, `temperature`, `top_p` | As in Chat Completions. |
| `text.format` | `text` or `json_schema`. |
| `stream` | Supported. |
| `tools: []`, `tool_choice: "auto"`, `parallel_tool_calls: true`, `include: []`, `background: false`, `truncation: "disabled"`, `top_logprobs: 0` | Accepted as "not set". |
| Anything else, such as `tools`, `reasoning`, `conversation`, `background: true` | 400 `unsupported_parameter`. |

`output` holds one message item per assistant message with text. A message that also called tools has `phase: "commentary"`, the last one `"final_answer"`; `output_text` in the OpenAI SDKs joins them all. With `json_schema`, `output` is one message with the validated JSON.

A stream sends `response.created`, `response.in_progress`, then for each message `response.output_item.added`, `response.content_part.added`, `response.output_text.delta`, `response.output_text.done`, `response.content_part.done` and `response.output_item.done`, and ends in `response.completed`, `response.incomplete` or `response.failed`, also when the host's timeout or `handler.close()` stops the run. `sequence_number` starts at 0. There is no `[DONE]`.

A response is `incomplete` with `incomplete_details.reason` `max_output_tokens`, `content_filter`, or `approval_required`, which is not an OpenAI value.

#### Stored conversations

Each stored conversation is one session in the agent's store. A response id holds its place in that session and is signed with `responseIdKey` for its caller. An id that was changed, deleted, or made for another caller answers 404, all alike. Changing the key ends every id.

- **Only the latest response can be continued.** An older one answers 409 `not_latest_response`, and `error.latest_response_id` names the latest. A client that lost an answer finds the conversation again that way.
- **One request at a time.** A second one on the same conversation answers 409 `response_in_progress`.
- **A turn that failed or was cut stays in the history**, with whatever its tools did. If it ran no tool and wrote no whole answer, the response before it can still be continued. Otherwise the failed turn is the latest, and the error carries its id in `error.latest_response_id`: a `json_schema` answer that did not match (502 `invalid_output`), or a run that failed after a tool ran. In a stream, continue from the id of the failed response.
- **A new conversation is dropped when its first run fails**, unless the client already got its id from a stream.
- **`GET` returns what the store keeps**: the status and the messages as the model wrote them. `usage`, `instructions`, `previous_response_id` and the request's options are not kept, nor is text that was cut before the message was complete. How a run ended is not kept either, so some statuses differ from the first answer: a response that failed, or that a tool ended (`endRun`), reads as `incomplete`, and **one that the provider cut (`max_output_tokens`, `content_filter`) or whose JSON did not match the schema reads as `completed`**. Take the status from the first answer or the stream's last event. A compaction removes nothing here: older responses stay readable until the conversation is deleted.
- **`DELETE` removes the whole conversation**, whichever of its responses is named. It needs `allowDelete: true`; otherwise it answers 403 `delete_not_allowed`.
- Several processes can serve one store. When two continue the same response at once, one answers 409 `conversation_changed` or `not_waiting`; this needs a store that checks the tip on append, as the first-party stores do.

### Approvals

In the Responses API, a tool call that needs an approval ends the response as `incomplete` with reason `approval_required`. The tool has not run. `prism.pending` lists what it waits for, by id and tool name; arguments and reasons are not sent, so show those on the host's own surface.

```json
{ "status": "incomplete", "prism": { "pending": [{ "approval_id": "approval_1", "kind": "tool_approval", "tool_name": "refund" }] } }
```

If the response is stored, the same caller answers with one `prism_decisions` item, which decides every pending approval:

```json
{
  "previous_response_id": "resp_...",
  "input": [{ "type": "prism_decisions", "decisions": [{ "approval_id": "approval_1", "outcome": "allow_once" }] }]
}
```

- `outcome` is `allow_once`, `allow_for_run`, `reject_once` or `reject_for_run`. `reason` is optional. An approval of kind `elicitation` takes its answer in `elicitation`.
- `held_by` on a pending entry names the packages that hold the call. No outcome releases it: an allow checks again, and the new response is `incomplete` too while the call is held. See [Holding a call](../../../docs/hooks.md#holding-a-call).
- The run goes on under the caller's principal, and its answer is a new response. `usage` covers that part of the run only, while `max_output_tokens` counts the run from its start. The rest of the run uses the agent's own model, whichever `model` was named.
- A missing, unknown or repeated id answers 400 `invalid_decisions`. A response that no longer waits answers 409 `not_waiting`.
- A message instead of decisions drops the call: the tool does not run, and the model is told that it was interrupted.
- When the agent's tools or configuration changed since it asked, the answer is 409 `approval_expired`. Send a message to go on.

With `store: true`, **whoever holds the caller's key can approve that caller's tool calls.** If another person must decide, use a policy or a host surface that asks them.

Chat Completions cannot ask anyone. When a tool call needs an approval, the request ends with 409 `approval_required` (with `stream`, an error frame), the tool does not run, and the session is dropped. For those clients, give the agent tools that need no approval, or a policy that decides without a person.

### Errors

Errors have the OpenAI shape, `{ "error": { "message", "type", "param", "code" } }`. In a chat stream the same object is the last frame, and no `[DONE]` follows it. In a Responses stream it is `response.error` of `response.failed`.

| Status | Codes |
| --- | --- |
| 400 | `invalid_request`, `invalid_json`, `unsupported_parameter`, `unsupported_role` |
| 401 | `invalid_api_key` |
| 403 | `forbidden_host`, `forbidden_origin` |
| 404, 405, 413, 415 | `not_found`, `model_not_found`, `method_not_allowed`, `request_too_large`, `unsupported_media_type` |
| 403 | `delete_not_allowed` |
| 400, 409 | `invalid_decisions`, `not_waiting`, `approval_expired` |
| 409 | `approval_required` (Chat Completions), `response_in_progress`, `not_latest_response`, `conversation_changed` |
| 429 | `overloaded` (every slot is taken, or every open conversation is busy), with `Retry-After` |
| 500 | `run_limit_exceeded`, `internal_error` |
| 502, 503, 504 | `invalid_output`, `host_draining` / `host_closed`, `request_timeout` |

Messages are fixed text. For `internal_error` the original message goes to the agent's `host.log` only, under the id in `correlation_id` and the `x-request-id` header.

The OpenAI SDKs repeat a request on 409 and 5xx by default, which would run the agent's tools again. Every error that can follow a started run therefore carries `x-should-retry: false`, which those SDKs obey. Another client must be told not to retry.

## Configuration

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `authorize` | `({ request, signal }) => { principal, ownership? } \| false`, may be async | required | Verifies the caller. `false` or a throw answers 401. Do not read the request body in it. Without it, construction throws `ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED`. |
| `models` | `Record<string, ModelRef>` | `prism` → the agent's model | The ids clients may name. A ref the agent cannot resolve throws at construction. |
| `allowedHosts` | `string[]` | loopback names, any port | Exact `Host` values, port included. Set it to serve any other name. |
| `allowedOrigins` | `string[]` | not checked | Exact `Origin` values. No CORS headers are sent. |
| `allowClientSystem` | `boolean` | `false` | See [Roles](#roles). |
| `allowSamplingParams` | `boolean` | `false` | Passes `temperature` and `top_p` in `providerOptions.extra` under those names. Whether they work depends on the provider; some refuse them. |
| `store` | `boolean` | `false` | Lets Responses clients store conversations. See [Stored conversations](#stored-conversations). |
| `responseIdKey` | `env:` or `keyring:` reference | required with `store` | Signs response ids. At least 32 characters. A literal value is refused. |
| `allowDelete` | `boolean` | `false` | Lets a caller delete its stored conversations. Needs a store that can delete. |
| `keepSessions` | `boolean` | `false` | Leaves the session of each request that is not stored in the store. |
| `redactor` | `SecretRedactor` | the agent's | Replaces the agent's redactor for these runs. |
| `lifecycle` | `HostLifecycle` from [`kit`](../kit/README.md) | absent | Serves `/healthz` and `/readyz`, refuses new requests with 503 while draining, and aborts what is left after its bound. |
| `limits` | see below | | Each value is a positive integer, and the host's value is the cap. |

| Limit | Default | Bounds |
| --- | --- | --- |
| `maxConcurrentRuns` | 32 | Requests that hold a slot at once, for all callers together: each run, and each `GET` or `DELETE` of a stored response, which may load the whole conversation |
| `maxRequestBytes` | 4 MiB | One request body, inline images included |
| `maxMessages` | 512 | Messages in one request |
| `maxOpenSessions` | 256 | Stored conversations open at once, for all callers; the least recently used idle one is closed to make room, and stays stored |
| `maxSessionsPerPrincipal` | 32 | Stored conversations one caller may have open at once |
| `idleSessionMs` | 900,000 | How long an idle stored conversation stays open |
| `runTimeoutMs` | 600,000 | One request, from admission to the end of its run |
| `keepAliveMs` | 5,000 | Idle time before a stream sends a `: keep-alive` comment. Also how long the host waits for a slow client to read the end of a stream it stopped |

`handler.close()` stops running requests (after the lifecycle's drain, when set), waits for their cleanup, and answers later requests with 503.

`Bun.serve` drops a streamed response that is silent for 10 seconds by default; the keep-alive comments prevent that, so keep `keepAliveMs` below its `idleTimeout`. A request without `stream` is silent until its run ends, and a proxy in front of the host may drop it: ask clients to stream long runs.

## Sessions and cost

- Unless it is stored, every request is a new session in the agent's store. The handler closes it and deletes it when the request ends, so the store must support deletion; otherwise construction throws `ERR_PRISM_OPENAI_SESSION_DELETE` unless you set `keepSessions: true`.
- A process that dies during a request leaves that session in the store. So does a delete that fails, which is logged. Sessions that the agent opens itself, such as a delegated child's, are not deleted.
- A stored conversation costs one session, which stays until it is deleted. Nothing expires it: remove old ones with `agent.sessions.delete`. The client sends only the new input, but the model still reads the whole history.
- A chat client sends the whole conversation each time. Each message is written to the store and sent to the model again.
- When a client disconnects, its run is aborted.

## Security

- `authorize` is required and runs before the body is read. The principal it returns is the run's principal.
- A response id works only for the principal and ownership scope it was made for. `responseIdKey` is added to the redactor of every run.
- Sessions belong to the caller: `ownership` from `authorize`, else `{ userId: "<kind length>:<kind>:<id>" }`.
- Run slots are shared by all callers. Put a per-key rate limit in `authorize` or in front of the host.
- The `Host` check stops DNS rebinding on a loopback host; it is not access control. Bind the address in `Bun.serve`, and put TLS in front of anything beyond loopback.
- Only `application/json` bodies are read.
- A client's `json_schema` is untrusted: it is at most 64 KiB and shapes only the answer.
