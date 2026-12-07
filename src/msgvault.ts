import { Context, Duration, Effect, Layer, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

/**
 * @description msgvault's message-import contract (v0.26.0,
 * `internal/messageimport/models.go`): unknown fields are rejected outside
 * `message.metadata`, a message carries at most one body field, and
 * `source.identifier` with `message.external_id` is the idempotency key.
 */

export const DEFAULT_MSGVAULT_URL = 'http://127.0.0.1:8377';
export const IMPORT_PATH = '/api/v1/import/message';

/**
 * @description The daemon's cap on one request body
 * (`apiimport.MaxRequestBytes`).
 */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * @description Field limits in characters (Unicode code points), from
 * models.go.
 */
export const LIMITS = {
  title: 4096,
  url: 4096,
  externalId: 256,
  senderName: 256,
  senderId: 200,
} as const;

export const ImportRequest = Schema.Struct({
  source: Schema.Struct({
    identifier: Schema.String,
    display_name: Schema.String,
    account_email: Schema.String,
  }),
  message: Schema.Struct({
    external_id: Schema.String,
    message_type: Schema.String,
    conversation: Schema.Struct({
      external_id: Schema.String,
      title: Schema.String,
    }),
    sender: Schema.Struct({
      name: Schema.String,
      url: Schema.String,
      id: Schema.String,
      email: Schema.optionalKey(Schema.String),
    }),
    title: Schema.optionalKey(Schema.String),
    url: Schema.String,
    sent_at: Schema.String,
    body_markdown: Schema.optionalKey(Schema.String),
    metadata: Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
    ),
  }),
});
export type ImportRequest = typeof ImportRequest.Type;

const ImportReply = Schema.Struct({
  status: Schema.Literals(['created', 'updated']),
});
export type ImportStatus = (typeof ImportReply.Type)['status'];

/**
 * @description An error reply's text: Huma's problem document carries `detail`,
 * msgvault's own handlers `message`. Both name the field and rule, never the
 * value.
 */
const ErrorReply = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
  ),
});

/**
 * @description The daemon refused this one message; others may still import.
 */
export class MsgvaultRejected extends Schema.TaggedError<
  MsgvaultRejected,
  { readonly brand: unique symbol }
>()('MsgvaultRejected', { message: Schema.String }) {}

/**
 * @description The daemon can't be reached or failed on its side; the run stops
 * instead of failing every remaining message the same way.
 */
export class MsgvaultUnavailable extends Schema.TaggedError<
  MsgvaultUnavailable,
  { readonly brand: unique symbol }
>()('MsgvaultUnavailable', { message: Schema.String }) {}

/**
 * @description While another msgvault operation holds the daemon's write gate,
 * an import is retried after this pause, up to this many tries in all.
 */
const BUSY_PAUSE = Duration.seconds(5);
const BUSY_ATTEMPTS = 30;

export const requestBytes = (json: string) =>
  new TextEncoder().encode(json).length;

/**
 * @description The local msgvault daemon's import endpoint. A daemon that runs
 * without an API key and is bound to loopback authorizes every request that
 * reaches it on 127.0.0.1 or localhost and has no `Origin` header
 * (`internal/api/middleware.go`, `classifyAPIRequestDirect`; `csrf.go`), so the
 * request carries no credential. A daemon that requires an API key refuses it,
 * and a 401 or 403 stops the run.
 */
export class Msgvault extends Context.Service<
  Msgvault,
  {
    readonly importMessage: (
      request: ImportRequest,
    ) => Effect.Effect<ImportStatus, MsgvaultRejected | MsgvaultUnavailable>;
  }
>()('@jasonkuhrt/github-to-msgvault/msgvault') {
  static readonly layer = (baseUrl: string) =>
    Layer.effect(
      Msgvault,
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const encode = Schema.encodeEffect(
          Schema.fromJsonString(ImportRequest),
        );
        const importMessage = Effect.fnUntraced(function* (
          request: ImportRequest,
        ) {
          const id = request.message.external_id;
          const json = yield* encode(request).pipe(
            Effect.mapError((error) =>
              MsgvaultRejected.make({
                message: `${id}: cannot encode (${error.message})`,
              }),
            ),
          );
          const bytes = requestBytes(json);
          if (bytes > MAX_REQUEST_BYTES)
            return yield* MsgvaultRejected.make({
              message: `${id}: request is ${bytes} bytes, over msgvault's ${MAX_REQUEST_BYTES}-byte cap`,
            });
          for (let attempt = 1; ; attempt++) {
            const response = yield* http
              .execute(
                HttpClientRequest.post(`${baseUrl}${IMPORT_PATH}`).pipe(
                  HttpClientRequest.bodyText(json, 'application/json'),
                  HttpClientRequest.acceptJson,
                ),
              )
              .pipe(
                Effect.timeout('60 seconds'),
                Effect.mapError(() =>
                  MsgvaultUnavailable.make({
                    message: `no answer from msgvault at ${baseUrl}`,
                  }),
                ),
              );
            const body: unknown = yield* response.json.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (response.status === 200 || response.status === 201) {
              const reply = yield* Schema.decodeUnknownEffect(ImportReply)(
                body,
              ).pipe(
                Effect.mapError(() =>
                  MsgvaultUnavailable.make({
                    message: `msgvault answered ${response.status} without an import status`,
                  }),
                ),
              );
              return reply.status;
            }
            const detail = Option.getOrUndefined(
              Schema.decodeUnknownOption(ErrorReply)(body),
            );
            // The daemon serializes its writes and turns a request away after
            // queueing it 10 s behind another operation; its own client
            // retries until the gate frees.
            if (
              response.status === 503 &&
              detail?.error === 'operation_in_progress' &&
              attempt < BUSY_ATTEMPTS
            ) {
              yield* Effect.sleep(BUSY_PAUSE);
              continue;
            }
            const reason =
              detail?.message ??
              detail?.detail ??
              detail?.errors?.[0]?.message ??
              '';
            const text = `msgvault HTTP ${response.status}${reason === '' ? '' : `: ${reason}`}`;
            if (
              response.status === 401 ||
              response.status === 403 ||
              response.status >= 500
            )
              return yield* MsgvaultUnavailable.make({ message: text });
            return yield* MsgvaultRejected.make({ message: `${id}: ${text}` });
          }
        });
        return Msgvault.of({ importMessage });
      }),
    );
}
