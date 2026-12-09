# WebM fixtures

Short real `MediaRecorder` outputs, one per browser engine, used by the WebM
timeline tests. Each `.json` holds the expected values, measured independently
with `ffprobe -show_packets` (packet count and timestamps) and an `ffmpeg`
decode (sample count). `chunkSizes` are the byte sizes of the `dataavailable`
chunks, in order; concatenated they are the `.webm` file.

Chromium writes 60 ms Opus packets. WebKit writes 2.5 ms packets.
