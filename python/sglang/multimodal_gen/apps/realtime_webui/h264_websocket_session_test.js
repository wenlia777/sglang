const assert = require("node:assert/strict");
const { H264WebSocketSession } = require("./h264_websocket_session.js");

class FakeWebSocket {}
FakeWebSocket.OPEN = 1;

class FakeMediaSource {
  static isTypeSupported(type) {
    return type === 'video/mp4; codecs="avc1.4D401F"';
  }
}

const video = {
  readyState: 0,
  videoWidth: 0,
  videoHeight: 0,
  addEventListener() {},
  cancelVideoFrameCallback() {},
};
const stats = [];
const session = new H264WebSocketSession({
  video,
  WebSocketImpl: FakeWebSocket,
  MediaSourceImpl: FakeMediaSource,
  onStats: (value) => stats.push(value),
});
const sent = [];
session.socket = {
  readyState: 1,
  bufferedAmount: 17,
  send: (value) => sent.push(JSON.parse(value)),
};

assert.equal(session.bufferedAmount, 17);
assert.equal(session.sendEvent({
  type: "event",
  kind: "camera_actions",
  event_id: 9,
  client_sent_epoch_ms: 1234,
  payload: { transitions: [] },
}), true);
assert.equal(sent[0].event_id, 9);
assert.equal(session.controlSentEpochByEvent.get(9), 1234);
assert.equal(FakeMediaSource.isTypeSupported('video/mp4; codecs="avc1.4D401F"'), true);

session.mediaFps = 24;
session._handleMetadata({
  type: "media_batch",
  num_frames: 1,
  repeated_frame: false,
  startup_dropped_frames: 8,
});
session._handleMetadata({ type: "media_batch", num_frames: 1, repeated_frame: true });
assert.equal(stats.at(-1).sourceFps, 24);
assert.equal(stats.at(-1).serverFps, 1);
assert.equal(stats.at(-1).deliveryFps, 2);
assert.equal(stats.at(-1).startupDroppedFrames, 0);
assert.equal(stats.at(-2).startupDroppedFrames, 8);

session._handleMetadata({
  type: "media_batch",
  first_frame_index: 7,
  num_frames: 1,
  bridge_encoder_feed_ms: 0,
});
session._handleMetadata({
  type: "media_encode_timing",
  first_frame_index: 7,
  bridge_encoded_epoch_ms: Date.now(),
  bridge_encoder_feed_ms: 6.5,
});
assert.equal(stats.at(-1).lastBridgeEncoderFeedMs, 6.5);
assert.equal(
  session.mediaBatches.find((item) => item.sourceFrameIndex === 7).bridgeEncoderFeedMs,
  6.5,
);

session._handleMetadata({
  type: "media_payload",
  sequence: 3,
  num_bytes: 4,
  server_sent_epoch_ms: Date.now() - 20,
});
session._queueMedia(new Uint8Array([1, 2, 3, 4]));
assert.equal(session.pendingPayloadTimings.length, 0);
assert.equal(session.appendQueue.length, 1);
assert.ok(stats.at(-1).lastWebSocketDownlinkMs >= 0);
session.sourceBuffer = {
  updating: false,
  appendBuffer(data) { this.lastData = data; },
};
session._appendNext();
assert.deepEqual(Array.from(session.sourceBuffer.lastData), [1, 2, 3, 4]);
session.activeAppendItem.receivedAtMs -= 12;
session.activeAppendItem.appendStartedAtMs -= 5;
session._handleAppendEnd();
assert.ok(stats.at(-1).lastMseQueueMs >= 7);
assert.ok(stats.at(-1).lastMseAppendMs >= 5);

class CloseAwareWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor() {
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    CloseAwareWebSocket.instances.push(this);
  }

  open() {
    this.readyState = CloseAwareWebSocket.OPEN;
    this.onopen?.();
  }

  receive(value) {
    this.onmessage?.({ data: value });
  }

  send(value) {
    this.sent.push(value);
  }

  serverClose(code, reason = "") {
    this.readyState = CloseAwareWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  close(code = 1000, reason = "") {
    this.serverClose(code, reason);
  }
}

class DrainSourceBuffer {
  constructor() {
    this.updating = false;
    this.appended = [];
    this.buffered = {
      length: 1,
      start: () => 0,
      end: () => 1,
    };
    this.listeners = new Map();
  }

  addEventListener(name, handler) {
    this.listeners.set(name, handler);
  }

  appendBuffer(value) {
    this.appended.push(value);
    this.updating = true;
  }

  finishAppend() {
    this.updating = false;
    this.listeners.get("updateend")?.();
  }

  remove() {}
}

class DrainMediaSource {
  static instances = [];

  static isTypeSupported(type) {
    return type === 'video/mp4; codecs="avc1.4D401F"';
  }

  constructor() {
    this.readyState = "open";
    this.endOfStreamCalls = 0;
    this.sourceBuffer = new DrainSourceBuffer();
    DrainMediaSource.instances.push(this);
  }

  addEventListener() {}
  removeEventListener() {}

  addSourceBuffer() {
    return this.sourceBuffer;
  }

  endOfStream() {
    this.endOfStreamCalls += 1;
    this.readyState = "ended";
  }
}

function drainVideo({ playError = null } = {}) {
  const listeners = new Map();
  return {
    readyState: 2,
    videoWidth: 96,
    videoHeight: 64,
    currentTime: 0,
    ended: false,
    hidden: true,
    addEventListener(name, handler) {
      const current = listeners.get(name) || [];
      current.push(handler);
      listeners.set(name, current);
    },
    emit(name) {
      for (const handler of listeners.get(name) || []) handler();
    },
    play() { return playError ? Promise.reject(playError) : Promise.resolve(); },
    pause() {},
    removeAttribute() {},
    load() {},
    cancelVideoFrameCallback() {},
  };
}

async function connectDrainSession({
  onState,
  onError,
  markPlayable = true,
  playError = null,
  sessionOptions = {},
}) {
  const video = drainVideo({ playError });
  const drainingSession = new H264WebSocketSession({
    video,
    WebSocketImpl: CloseAwareWebSocket,
    MediaSourceImpl: DrainMediaSource,
    onState,
    onError,
    ...sessionOptions,
  });
  const connected = drainingSession.connect({
    first_frame: "data:image/png;base64,AA==",
    fps: 24,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const socket = CloseAwareWebSocket.instances.at(-1);
  socket.open();
  socket.receive(JSON.stringify({ type: "status", state: "connected" }));
  await connected;
  if (markPlayable) video.emit("loadeddata");
  return {
    video,
    session: drainingSession,
    socket,
    mediaSource: DrainMediaSource.instances.at(-1),
  };
}

async function testGracefulCloseDrainsMseWithoutError() {
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:h264-drain-test";
  URL.revokeObjectURL = () => {};
  try {
    const errors = [];
    const states = [];
    const { video, session: drainingSession, socket, mediaSource } = (
      await connectDrainSession({
        onState: (state) => states.push(state),
        onError: (error) => errors.push(error),
      })
    );
    socket.receive(new Uint8Array([0, 0, 0, 1]).buffer);
    assert.equal(mediaSource.sourceBuffer.updating, true);
    socket.receive(JSON.stringify({
      type: "stream_complete",
      chunk_index: 0,
      num_frames: 2,
      encoded_frames: 2,
    }));
    assert.equal(drainingSession.state, "draining");
    assert.equal(mediaSource.endOfStreamCalls, 0);
    socket.serverClose(1000, "generation complete");
    assert.equal(drainingSession.state, "draining");
    assert.equal(errors.length, 0);
    assert.equal(video.hidden, false);
    assert.equal(mediaSource.endOfStreamCalls, 0);

    mediaSource.sourceBuffer.finishAppend();
    assert.equal(mediaSource.endOfStreamCalls, 1);

    video.ended = true;
    video.emit("ended");
    assert.equal(drainingSession.state, "closed");
    assert.equal(states.includes("error"), false);
    assert.equal(states.at(-2), "draining");
    assert.equal(states.at(-1), "closed");

    const closeOnlyErrors = [];
    const closeOnly = await connectDrainSession({
      onState: () => {},
      onError: (error) => closeOnlyErrors.push(error),
    });
    closeOnly.socket.serverClose(1001, "server going away");
    assert.equal(closeOnly.session.state, "draining");
    assert.equal(closeOnlyErrors.length, 0);
    closeOnly.video.ended = true;
    closeOnly.video.emit("ended");
    assert.equal(closeOnly.session.state, "closed");

    const terminalFirstStates = [];
    const terminalFirst = await connectDrainSession({
      onState: (state) => terminalFirstStates.push(state),
      onError: (error) => errors.push(error),
      markPlayable: false,
    });
    terminalFirst.socket.receive(JSON.stringify({
      type: "stream_complete",
      encoded_frames: 1,
    }));
    assert.equal(terminalFirst.session.state, "draining");
    terminalFirst.video.emit("loadeddata");
    assert.equal(terminalFirst.session.state, "draining");
    assert.equal(terminalFirst.video.hidden, false);
    assert.equal(terminalFirstStates.at(-1), "draining");
    terminalFirst.video.ended = true;
    terminalFirst.video.emit("ended");
    assert.equal(terminalFirst.session.state, "closed");

    const removeUpdate = await connectDrainSession({
      onState: () => {},
      onError: (error) => errors.push(error),
    });
    removeUpdate.session.state = "draining";
    removeUpdate.session.activeAppendItem = null;
    removeUpdate.mediaSource.sourceBuffer.updating = true;
    removeUpdate.mediaSource.sourceBuffer.buffered.length = 0;
    assert.equal(removeUpdate.mediaSource.endOfStreamCalls, 0);
    removeUpdate.mediaSource.sourceBuffer.finishAppend();
    assert.equal(removeUpdate.mediaSource.endOfStreamCalls, 1);
    assert.equal(removeUpdate.session.state, "closed");

    const timeupdate = await connectDrainSession({
      onState: () => {},
      onError: (error) => errors.push(error),
    });
    timeupdate.socket.receive(JSON.stringify({ type: "stream_complete", encoded_frames: 1 }));
    assert.equal(timeupdate.session.state, "draining");
    timeupdate.video.currentTime = 0.995;
    timeupdate.video.emit("timeupdate");
    assert.equal(timeupdate.video.ended, false);
    assert.equal(timeupdate.session.state, "closed");

    const rejectionStates = [];
    const rejectedPlay = await connectDrainSession({
      onState: (state, details) => rejectionStates.push({ state, details }),
      onError: (error) => errors.push(error),
      playError: new Error("autoplay blocked"),
      sessionOptions: {
        drainPlaybackGraceMs: 5,
        drainPlaybackMaxWaitMs: 20,
      },
    });
    rejectedPlay.socket.receive(JSON.stringify({
      type: "stream_complete",
      encoded_frames: 1,
    }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rejectedPlay.session.state, "draining");
    assert.equal(rejectionStates.at(-1).details.playbackError, "autoplay blocked");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(rejectedPlay.session.state, "closed");
    assert.equal(rejectionStates.at(-1).details.drainTimedOut, true);
    assert.ok(rejectionStates.at(-1).details.remainingPlaybackMs > 0);
    assert.equal(errors.length, 0);
  } finally {
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  }
}

testGracefulCloseDrainsMseWithoutError()
  .then(() => console.log("h264_websocket_session_test: ok"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
