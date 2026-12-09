/**
 * Bun-native GraphQL subscription endpoint.
 *
 * Why this exists
 * ---------------
 * Hoppscotch ships its subscriptions through `@nestjs/graphql`'s
 * `GqlSubscriptionService`, which attaches a `ws` WebSocketServer to the
 * `node:http` server returned by the HTTP adapter. Under the Bun runtime the
 * `upgrade` event is emitted and the 101 handshake response is written to the
 * socket, but those bytes are never flushed to the client, so no browser can
 * ever complete the handshake. (Verified with a raw socket client: the upgrade
 * listener runs, `socket.write("HTTP/1.1 101 ...")` executes, the peer receives
 * nothing.)
 *
 * Bun does have a first-class WebSocket implementation, so this module serves
 * the very same subscriptions from a `Bun.serve()` server instead, speaking the
 * legacy `subscriptions-transport-ws` wire protocol that the Hoppscotch
 * frontend's `SubscriptionClient` uses. Execution goes through the GraphQL
 * schema that Nest already built, so resolvers, guards (`GqlAuthGuard`) and
 * interceptors behave exactly as they do for queries and mutations.
 *
 * The listen port is ephemeral and announced on stdout; `server.ts` (the Dopame
 * entrypoint) parses that line and bridges the browser-facing socket to it.
 */
import type { INestApplication } from '@nestjs/common';
import { GraphQLSchemaHost } from '@nestjs/graphql';
import { ExecutionResult, GraphQLError, parse, subscribe, validate } from 'graphql';
import type { GraphQLSchema } from 'graphql';

type SubscriptionIterator = AsyncIterableIterator<ExecutionResult>;

type ConnectionParams = {
  headers?: Record<string, string>;
  [key: string]: unknown;
};

type SocketState = {
  headers: Headers;
  connection: ConnectionParams;
  operations: Map<string, SubscriptionIterator>;
};

const PATH = '/graphql';

function parseCookieHeader(header: string | null | undefined) {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;

    const name = part.slice(0, separator).trim();
    if (!name) continue;

    let value = part.slice(separator + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // keep the raw value when it is not valid percent-encoding
    }
    cookies[name] = value;
  }

  return cookies;
}

/**
 * Build the same context object the removed `SubscriptionServer.onConnect`
 * produced: an object whose `headers` property is what `GqlAuthGuard` treats as
 * the request (passport's JWT strategy reads `request.headers.authorization`,
 * the cookie extractor reads `request.cookies`).
 */
function buildContext(state: SocketState) {
  const headers: Record<string, string> = {};
  state.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const params = state.connection?.headers ?? {};
  for (const key of Object.keys(params)) {
    if (params[key] != null) headers[key.toLowerCase()] = params[key];
  }

  headers.cookies = parseCookieHeader(headers.cookie) as unknown as string;

  const request = {
    headers,
    cookies: headers.cookies,
  };

  return {
    headers,
    req: request,
    res: {},
    connection: { context: { headers } },
  };
}

function errorPayload(errors: readonly GraphQLError[]) {
  return errors.map((error) => error.toJSON());
}

export function startBunGraphQLWsServer(app: INestApplication) {
  const bun = (globalThis as { Bun?: any }).Bun;
  if (!bun?.serve) {
    console.warn(
      '[bun-graphql-ws] Bun runtime not detected, subscriptions are unavailable.',
    );
    return null;
  }

  const schema: GraphQLSchema = app.get(GraphQLSchemaHost).schema;

  const server = bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,

    fetch(request: Request, srv: any) {
      const url = new URL(request.url);
      if (url.pathname !== PATH) {
        return new Response('Not found', { status: 404 });
      }

      if (srv.upgrade(request, { data: { headers: request.headers } })) {
        return undefined;
      }

      return new Response('Expected a WebSocket upgrade request', {
        status: 400,
      });
    },

    websocket: {
      open(socket: any) {
        const state: SocketState = {
          headers: socket.data.headers,
          connection: {},
          operations: new Map(),
        };
        socket.data.state = state;
      },

      async message(socket: any, raw: string | Uint8Array) {
        const state: SocketState = socket.data.state;

        let message: any;
        try {
          message = JSON.parse(
            typeof raw === 'string' ? raw : new TextDecoder().decode(raw),
          );
        } catch {
          return;
        }
        if (!message || typeof message.type !== 'string') return;

        switch (message.type) {
          case 'connection_init': {
            state.connection = (message.payload ?? {}) as ConnectionParams;
            socket.send(JSON.stringify({ type: 'connection_ack' }));
            return;
          }

          case 'connection_terminate': {
            socket.close();
            return;
          }

          case 'stop': {
            const iterator = state.operations.get(message.id);
            if (iterator) {
              state.operations.delete(message.id);
              try {
                await iterator.return?.();
              } catch {
                // iterator already finished
              }
            }
            return;
          }

          case 'start': {
            await startOperation(socket, state, schema, message);
            return;
          }

          default:
            return;
        }
      },

      close(socket: any) {
        const state: SocketState | undefined = socket.data.state;
        if (!state) return;
        for (const iterator of state.operations.values()) {
          try {
            iterator.return?.();
          } catch {
            // ignore
          }
        }
        state.operations.clear();
      },
    },
  });

  console.log(`[bun-graphql-ws] listening on 127.0.0.1:${server.port}`);

  return server;
}

async function startOperation(
  socket: any,
  state: SocketState,
  schema: GraphQLSchema,
  message: any,
) {
  const id = String(message.id);
  const payload = message.payload ?? {};
  const send = (value: unknown) => socket.send(JSON.stringify(value));

  let document;
  try {
    document = parse(payload.query ?? '');
  } catch (error) {
    send({ id, type: 'error', payload: [(error as GraphQLError).toJSON()] });
    return;
  }

  const validationErrors = validate(schema, document);
  if (validationErrors.length > 0) {
    send({ id, type: 'error', payload: errorPayload(validationErrors) });
    return;
  }

  let iterator: SubscriptionIterator;
  try {
    const result = await subscribe({
      schema,
      document,
      contextValue: buildContext(state),
      variableValues: payload.variables ?? undefined,
      operationName: payload.operationName ?? undefined,
    });

    if (!isAsyncIterable(result)) {
      send({ id, type: 'data', payload: result });
      send({ id, type: 'complete' });
      return;
    }
    iterator = result;
  } catch (error) {
    send({
      id,
      type: 'error',
      payload: [
        error instanceof GraphQLError
          ? error.toJSON()
          : { message: String((error as Error)?.message ?? error) },
      ],
    });
    return;
  }

  state.operations.set(id, iterator);

  try {
    for await (const value of iterator) {
      if (!state.operations.has(id)) return;
      send({ id, type: 'data', payload: value });
    }
    if (state.operations.has(id)) {
      state.operations.delete(id);
      send({ id, type: 'complete' });
    }
  } catch (error) {
    if (state.operations.has(id)) {
      state.operations.delete(id);
      send({
        id,
        type: 'error',
        payload: [{ message: String((error as Error)?.message ?? error) }],
      });
    }
  }
}

function isAsyncIterable(value: unknown): value is SubscriptionIterator {
  return (
    !!value &&
    typeof (value as SubscriptionIterator)[Symbol.asyncIterator] === 'function'
  );
}