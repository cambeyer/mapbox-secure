# How mapbox-secure handles traffic

This page covers cancellation, streaming, token scrubbing and the connections to Mapbox. You don't need any of it to use the library. Read it when you tune `timeoutMs`, debug a stalled request, or want to know what the endpoint does with your data.

Back to the [README](https://github.com/cambeyer/mapbox-secure#readme).

## Contents

- [Cancellation](#cancellation)
- [Streaming and memory](#streaming-and-memory)
- [Token scrubbing](#token-scrubbing)
- [Body safety errors](#body-safety-errors)
- [Connections to Mapbox](#connections-to-mapbox)
- [HTTP/1.1 fallback](#http11-fallback)
- [A Node bug with HTTP/2 sockets](#a-node-bug-with-http2-sockets)
- [Throughput](#throughput)

## Cancellation

GL JS cancels requests all the time. Pan or zoom, and every tile that is no longer on screen is aborted. mapbox-secure stops work on a cancelled request at once, whatever stage it has reached:

| The browser cancels while…            | What happens                                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` or your rules are running | Mapbox is never contacted. `request.signal` aborts, so your own slow work (database lookups, `fetch`) can stop too: pass it along.        |
| Waiting for Mapbox to respond         | The upstream request is aborted. Over HTTP/2 that is a single `RST_STREAM`, and the connection stays open for the next tile.              |
| The response is streaming             | Every stage (decoder, scrubber, encoder) is torn down and the request to Mapbox is reset at once, however little of the response is left. |

There is no draining: the request to Mapbox is cancelled immediately. A browser that leaves between Mapbox's response and the start of streaming is noticed too.

Each cancellation emits one `cancelled` event. It records:

- the stage: `authorizing`, `awaiting-upstream` (before the response starts streaming to the browser, which is moments after Mapbox's response headers arrive) or `streaming` (after);
- the bytes already written to the response (some may still have been in transit when the browser went away).

Cancellations are never reported as errors, so your error metrics stay clean.

### Browsers that stop reading

A browser that takes nothing for four times `timeoutMs` (one minute by default) is treated as gone. The request to Mapbox is cancelled and reported as `cancelled` at the `streaming` stage.

- Data that still fits in the operating system's socket buffer or the browser's HTTP/2 window counts as taken. So the clock starts once those are full, even if Mapbox is still sending.
- The longer allowance keeps browsers on slow links from being cut off. They receive data in bursts as their buffers drain.
- A browser reading slower than about 8 KB/s can still pause that long between bursts and be cut off.

### `handleRequest` and cancellation

`handleRequest` learns that the browser left from the `Request`'s `signal`, or from the returned body being cancelled. If something in front of it answers instead (a timeout middleware, for example) and its body is never read, the request to Mapbox is treated like a browser that stopped reading. It is cancelled after four times `timeoutMs` and reported as `cancelled`, or reported as an `error` after `timeoutMs` if Mapbox hadn't answered yet.

### Responses that Mapbox cuts off

When Mapbox cuts a response off partway, the body fails with `Mapbox ended the response early`, so the browser sees the cut instead of a short body. Frameworks that log stream errors, such as Hono, Koa and Next.js, print it, besides the `error` event.

A body cut short ends with an error instead of looking complete whenever that can be detected: from its `Content-Length`, its compression, an HTTP/2 stream reset with an error code, or the connection failing. The browser sees that error over HTTP/1.1 and HTTP/2. Over HTTP/1.0, such as nginx's default `proxy_pass`, a body without a length can't be ended with an error, so set `proxy_http_version 1.1;`.

### Testing

The real-browser tests pan GL JS rapidly while tiles are in flight. They check that every tile cancelled before Mapbox answered was aborted upstream. Against the live Mapbox API, a rapid pan across seven cities cancelled 70 tiles with zero errors.

## Streaming and memory

Nothing is buffered beyond:

- what the token check needs: normally one chunk of a compressed tile, never more than 1 MB;
- what a slow browser hasn't read yet: about 3 MB at most (its 1 MB HTTP/2 window plus up to 2 MB of buffering), plus a few MB of compression state while text is being re-encoded.

A slow browser never holds up other requests on the same connection to Mapbox.

TileJSON documents, which are small, are rewritten whole. In TileJSON, absolute 3D tile URLs are rewritten to `mapbox://3dtiles/…`, so GL JS sends them through the endpoint too. Mapbox returns such URLs for some 3D tilesets, and for others when a map sets `language` or `worldview`; GL JS would otherwise fetch them straight from Mapbox. This happens in documents up to 1 MB, far larger than real TileJSON.

Encodings:

- Compressed tiles pass through untouched whenever the browser accepts their encoding (every browser accepts gzip).
- Text is re-encoded with fast Brotli, or fast gzip for browsers without Brotli.
- Tiles the browser can't take in their encoding are sent uncompressed.
- With `uncompressed: true` (the default under Next.js), every body is sent uncompressed.

For `timeoutMs`, compressed data counts as progress only once it decodes to something. A compressed response that decodes to nothing for over 1 MB is refused, so a compressed drip times out instead of holding the request open.

`Range` is forwarded only for raster-array tiles; elsewhere it's ignored. Each range is scrubbed together with the bytes around it, so a token can't be pieced together from partial responses.

## Token scrubbing

Every response body and header is checked for your token, in every compression format Mapbox uses and across chunk boundaries.

- **Text responses** (styles, TileJSON) are redacted as they stream. Every long segment of the token is replaced with the same number of bytes, so `.`, `%2E` or `\u002e` separators make no difference.
- **Compressed binary tiles** pass through untouched while a decoded copy is scanned. If the token appears, or the decoded body ends in the start of it, the response is aborted before any of the token is released.
- **Also scrubbed:** allowlisted response headers, partial (`Range`) responses, and the errors in `onEvent`.

This guards against Mapbox echoing the token, not against a malicious upstream, which receives your token anyway.

### Errors in events

An `error` event carries a clean copy of what was thrown, never the original:

- an instance of the nearest built-in error class (`TypeError`, `DOMException`, mapbox-secure's own errors, …);
- with `name`, `message`, `stack`, `code` and other plain fields, plus `cause` and `errors`;
- with your token replaced by `x`s everywhere.

Binary data, class instances and fields whose names contain the token are left out. A thrown string or plain object is copied the same way.

## Body safety errors

When a compressed tile passing through untouched is aborted because it looked unsafe, the `error` event's `error` is one of these exported classes, so you can alert on them with `instanceof`:

| Class                   | Meaning                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `TokenInBodyError`      | The decoded tile contained your token ("access token appeared in a binary response").                                    |
| `TrailingDataError`     | Data after the end of the compressed body ("Data after the end of the compressed body").                                 |
| `UnproductiveBodyError` | Compressed data that decodes to nothing for over 1 MB ("Compressed data stopped producing output").                      |
| `OversizedBodyError`    | Data that decompresses to over 16 MB and more than 100 times its compressed size, or to over 64 MB. No map content does. |

- `OversizedBodyError` also applies to text and decoded responses. So does `UnproductiveBodyError`: compressed text and decoded responses that produce no output for over 1 MB end with it.
- Text and decoded responses are scrubbed as they stream instead. Bytes after the end of their compressed data are dropped, and corrupt data ends the response with zlib's own error.
- Bytes after a gzip body are read as the start of another gzip member. So they usually fail with zlib's "incorrect header check" rather than `TrailingDataError`.

Alert on every `error` event, not only these classes. In each case the response was aborted, so nothing leaked.

## Connections to Mapbox

Upstream traffic uses pooled HTTP/2 connections. They avoid a fresh TLS handshake after every cancelled tile.

### Pooling

- **Shared pools.** Handlers with the same settings share one HTTP/2 pool (and the default HTTP/1.1 agent). Creating a handler per request or on hot reload opens no new connections to Mapbox.
- **When a new connection opens.** Only when the existing ones reach the server's concurrent-stream limit (at most 128 per connection). New connections assume the limit the server last announced, so a burst is spread over enough connections at once.
- **Standby connection.** A second connection is opened before the current one reaches 75% of its stream or cancellation budget, so rotation doesn't stall requests.
- **Idle connections.** HTTP/2 connections close after 230 seconds idle (Mapbox closes them at 240). HTTP/1.1 connections close after 60 seconds.
- **Rotation.** A connection stops taking new requests once its cancellations plus the requests running on it reach 200. It is retired gracefully at 200 cancellations, before servers' rapid-reset protection would drop it, so the requests still running on it finish normally.
- **Refused responses.** A response the endpoint refuses (a redirect, Mapbox refusing your token, a script) is read and dropped if it ends within 64 KB and a second, so its connection can be reused. Otherwise it is cancelled.
- **Closing.** A retired connection, or one the server sent GOAWAY on, is closed as soon as its last request ends, even if the server never closes its side. A connection still opening when its last request ends is closed if no new request takes it over within a second (or the health-check interval, if shorter).

### Flow control

Each stream gets a 1 MB window and each connection 32 MB. HTTP/2's 64 KB defaults make large 3D tiles load many times slower.

### Health checks

The health-check interval is a quarter of `timeoutMs`, at most 5 seconds (3.75 seconds by default).

A connection is pinged, at most once per interval:

- while a request on it waits for Mapbox to answer;
- while a response is streaming but nothing has arrived for an interval (unless the browser has stopped reading);
- when a request gives up before Mapbox answers.

A connection that doesn't answer within the same interval after the ping, and receives nothing else meanwhile, is dropped:

- requests still waiting on it are retried on another connection;
- responses cut off by it fail;
- responses that had already fully arrived finish streaming to their browsers first.

So keep `timeoutMs` at least five times your round-trip time to Mapbox.

Other details:

- A connection that Mapbox is closing (after GOAWAY) can't be pinged. A request still waiting on it is only given up after `timeoutMs`. It is not retried, because Mapbox may still be answering it.
- On Bun, `socket.bytesRead` stays 0, so the health check counts received bytes itself. Busy connections are not dropped.
- Over HTTP/1.1 (`http2: false`, an `agent`, or the fallback), Node stops reading a connection while the browser isn't keeping up. A connection that drops then is only noticed after `timeoutMs`.

### HTTP/1.1 agent

The default HTTP/1.1 agent keeps connections alive. An `agent` you pass is used as is. `http2: true` together with `agent` throws.

For the default `https` upstream, the `agent` must be an `https.Agent` or a tunnelling agent such as `HttpsProxyAgent`. A request that the agent would send without TLS is refused.

## HTTP/1.1 fallback

If HTTP/2 isn't available or a connection fails, requests fall back to HTTP/1.1 automatically, and failed streams are retried on another connection. Set `http2: false` to always use HTTP/1.1.

- **No HTTP/2 at the server.** That origin uses HTTP/1.1 for five minutes, over keep-alive connections. There, cancelling closes the socket.
- **No HTTP/2 in the runtime.** On Cloudflare Workers, `http2.connect` fails with `ERR_METHOD_NOT_IMPLEMENTED`, and that origin switches to HTTP/1.1 for good.
- **Stalled handshake.** If an HTTP/2 handshake doesn't finish within one health-check interval after the connection opens, or the server's first SETTINGS frame allows no concurrent streams, the origin uses HTTP/1.1 for a minute. If the server later lowers the limit to zero, that connection is closed gracefully; requests it had already queued wait for their answer or `timeoutMs`.
- Neither of the two timed switches happens while another HTTP/2 connection to that origin is working.
- **No connection.** A connection that can't be established within `timeoutMs` is dropped, and the next request tries a fresh one. If Mapbox can't be reached at all (the name doesn't resolve, or the connection is refused), the request fails at once with that error.
- **Other connection failures.** If a new HTTP/2 connection fails for any other reason, only the affected requests fall back to HTTP/1.1.
- **Stream failures.** A request whose stream fails on a working connection before Mapbox answers is retried once over HTTP/2 on another connection (straight over HTTP/1.1 if the origin has switched meanwhile). If that also fails, it is retried once over HTTP/1.1.
- **Refused streams.** Streams the server refuses (`REFUSED_STREAM`, which means it never processed them) are retried on other connections up to three more times first.

## A Node bug with HTTP/2 sockets

When Mapbox ends a connection with an error (a GOAWAY with an error code, or a protocol error) while a write on it is still in flight, Node's HTTP/2 client stops reading that TLS socket and never notices it close. Its file descriptor stays open until the process exits.

- Node's own client does the same without mapbox-secure. The only workaround uses Node internals, so the library leaves it to a Node fix.
- Mapbox rarely ends connections this way. Restarts clear any that build up.
- For the same reason, a connection the library drops while a lot of request data is still queued to a Mapbox that has stopped reading can keep the process alive until those writes finish or TCP gives up. A shutdown handler that needs a prompt exit should call `process.exit()` after `server.close()`.

An HTTP/2 framing violation makes Node close the whole connection. The other responses on it fail as errors, never as complete.

## Throughput

Re-encoding text responses uses libuv's thread pool, which `fs` and DNS also share. On busy servers, raise `UV_THREADPOOL_SIZE` (for example to 8).
