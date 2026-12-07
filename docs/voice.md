# Read aloud

Send `POST /api/voice/speak` with JSON `{"agent":"grok","text":"The room is open."}`.
Plain browser clients request audio with `Accept: audio/wav` or `?audio=1`.
Clients without either opt-in receive the existing empty 204 response. An explicitly
configured legacy reader remains available for local embeddings with their own reader.

The room sends each sentence to `POST /tts` on the Kokoro service. Set
`KOKORO_URL` to an HTTP origin on `127.0.0.1` or `localhost` to override the
default `http://127.0.0.1:18793`. The room requests `af_heart` for each seat.
The installed service synthesizes at 1.43×. The room leaves the service lifecycle to launchd.

On a Mac with the Kokoro LaunchAgent already installed, check the service and play a
line through the running room (adjust the ports if you changed them):

```sh
curl --fail --silent --show-error http://127.0.0.1:18793/health
clip="$(mktemp -t agent-room-voice)"
curl --fail --silent --show-error http://127.0.0.1:4310/api/voice/speak \
  -H 'Content-Type: application/json' -H 'Accept: audio/wav' \
  --data '{"agent":"grok","text":"The house is open."}' \
  -o "$clip" && afplay "$clip"
rm -f "$clip"
```

This check requests Kokoro audio only; it does not use the browser fallback.

A single sentence returns a complete WAV. A multi-sentence response sends one
PCM WAV header and flushes the audio in sentence order. The RIFF size at byte 4
and data size at byte 40 use `0xffffffff` until the HTTP stream ends. Clients that
buffer the response for Web Audio should replace these markers
with the buffer length minus 8 and minus 44 respectively before decoding.

The room allows 1.5 seconds to connect and 20 seconds for the audio response,
including time spent waiting for the client to receive it.

If Kokoro fails before sending audio, the endpoint returns HTTP 503 with
`fallback: true` and a reason, so the browser can offer Web Speech.
If synthesis fails after audio begins, the request terminates. Read aloud uses the
browser's system voice if the Kokoro response is incomplete or cannot be decoded.
Stopping playback aborts the request so the room can close its upstream connection.
