import { startConnection, REALTIME_CALLS_URL } from '../../service/realtimeAPI/startConnection';

jest.mock('../../service/function_calling', () => ({
  __esModule: true,
  default: { switchTab: jest.fn().mockResolvedValue({ ok: true }) },
}));
jest.mock('../../utils/transcriptService', () => ({
  addFunctionCallToSession: jest.fn(),
}));

const BACKEND = 'https://openaibackend-production.up.railway.app'; // default when NEXT_PUBLIC_API_BASE_URL is unset

global.fetch = jest.fn();

let mockTrack;
let mockStream;
let mockDataChannel;
let mockPeerConnection;
let mockAudioElement;

const originalMediaDevices = global.navigator.mediaDevices;
const originalCreateElement = document.createElement;

const keyResponse = (overrides = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    ephemeralKey: 'ek_mock',
    model: 'gpt-realtime-2.1-mini',
    idleTimeoutMs: 120000,
    maxSessionMs: 900000,
    ...overrides,
  }),
});

const handler = (type) => mockDataChannel.addEventListener.mock.calls.find((c) => c[0] === type)[1];
const send = (handlerFn, event) => handlerFn({ data: JSON.stringify(event) });

describe('startConnection (OpenAI Realtime GA)', () => {
  beforeAll(() => {
    document.createElement = jest.fn().mockImplementation((tag) =>
      tag === 'audio' ? mockAudioElement : originalCreateElement.call(document, tag)
    );
  });

  afterAll(() => {
    global.navigator.mediaDevices = originalMediaDevices;
    document.createElement = originalCreateElement;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockTrack = { id: 'mock-track', stop: jest.fn() };
    mockStream = {
      getTracks: jest.fn().mockReturnValue([mockTrack]),
      getAudioTracks: jest.fn().mockReturnValue([mockTrack]),
    };
    mockDataChannel = { addEventListener: jest.fn(), send: jest.fn(), readyState: 'open' };
    mockPeerConnection = {
      connectionState: 'new',
      onconnectionstatechange: null,
      ontrack: null,
      addTrack: jest.fn(),
      createDataChannel: jest.fn().mockReturnValue(mockDataChannel),
      createOffer: jest.fn().mockResolvedValue({ type: 'offer', sdp: 'mock-sdp-offer' }),
      setLocalDescription: jest.fn().mockResolvedValue(undefined),
      setRemoteDescription: jest.fn().mockResolvedValue(undefined),
      close: jest.fn(),
    };
    mockAudioElement = { autoplay: false, srcObject: null };
    global.RTCPeerConnection = jest.fn().mockImplementation(() => mockPeerConnection);
    global.navigator.mediaDevices = { getUserMedia: jest.fn().mockResolvedValue(mockStream) };

    global.fetch.mockImplementation(async (url) => {
      if (url.includes('/getEKey')) return keyResponse();
      if (url === REALTIME_CALLS_URL) return { ok: true, status: 201, text: async () => 'mock-sdp-answer' };
      if (url.includes('/realtime/usage')) return { ok: true };
      throw new Error(`Unhandled fetch to ${url}`);
    });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('establishes a GA WebRTC session: key, mic, SDP to /v1/realtime/calls, session.update', async () => {
    const result = await startConnection({});

    expect(global.fetch).toHaveBeenCalledWith(`${BACKEND}/getEKey`);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(mockPeerConnection.addTrack).toHaveBeenCalledWith(mockTrack, mockStream);
    expect(mockAudioElement.autoplay).toBe(true);
    expect(mockPeerConnection.createDataChannel).toHaveBeenCalledWith('oai-events');

    // GA endpoint, ephemeral key, and NO model in the URL (the key carries it).
    expect(REALTIME_CALLS_URL).toBe('https://api.openai.com/v1/realtime/calls');
    expect(global.fetch).toHaveBeenCalledWith(
      REALTIME_CALLS_URL,
      expect.objectContaining({
        method: 'POST',
        body: 'mock-sdp-offer',
        headers: { Authorization: 'Bearer ek_mock', 'Content-Type': 'application/sdp' },
      })
    );
    expect(mockPeerConnection.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'mock-sdp-answer' });

    handler('open')();
    const [update, create] = mockDataChannel.send.mock.calls.map((c) => JSON.parse(c[0]));
    expect(update.type).toBe('session.update');
    expect(update.session.type).toBe('realtime');
    expect(update.session.output_modalities).toEqual(['audio']);
    expect(update.session.tool_choice).toBe('auto');
    expect(update.session.instructions).toBeTruthy();
    expect(update.session.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['fetchWeatherForecast', 'createReservationEvent', 'switchTab'])
    );
    // Retired beta fields must not be sent.
    for (const retired of ['modalities', 'input_audio_transcription', 'turn_detection', 'temperature', 'max_response_output_tokens']) {
      expect(update.session[retired]).toBeUndefined();
    }
    expect(create).toEqual({ type: 'response.create' });
    expect(mockDataChannel.send).toHaveBeenCalledTimes(2);

    expect(result).toEqual(
      expect.objectContaining({
        pc: mockPeerConnection,
        dc: mockDataChannel,
        audioEl: mockAudioElement,
        stream: mockStream,
        functionCalls: [],
        model: 'gpt-realtime-2.1-mini',
      })
    );
    expect(typeof result.dispose).toBe('function');
    result.dispose();
  });

  test('asks for the microphone BEFORE minting the short-lived key', async () => {
    const order = [];
    navigator.mediaDevices.getUserMedia.mockImplementation(async () => {
      order.push('mic');
      return mockStream;
    });
    global.fetch.mockImplementation(async (url) => {
      if (url.includes('/getEKey')) order.push('key');
      return url.includes('/getEKey')
        ? keyResponse()
        : { ok: true, status: 201, text: async () => 'answer' };
    });
    (await startConnection({})).dispose();
    expect(order).toEqual(['mic', 'key']);
  });

  test('microphone denied: friendly error, nothing else opened', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    navigator.mediaDevices.getUserMedia.mockRejectedValueOnce(denied);
    const onConnectionFailed = jest.fn();

    await expect(startConnection({ onConnectionFailed })).rejects.toThrow(/Microphone access was blocked/);
    expect(onConnectionFailed).toHaveBeenCalledWith(expect.stringContaining('Microphone access was blocked'));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(global.RTCPeerConnection).not.toHaveBeenCalled();
  });

  test('backend unreachable: says so, and releases the microphone', async () => {
    global.fetch.mockImplementationOnce(() => Promise.reject(new Error('Failed to fetch')));

    await expect(startConnection({})).rejects.toThrow(/Could not reach the voice server/);
    expect(mockTrack.stop).toHaveBeenCalled();
    expect(global.RTCPeerConnection).not.toHaveBeenCalled();
  });

  test('backend returns an error (e.g. bad OpenAI key): its message is surfaced', async () => {
    global.fetch.mockImplementationOnce(async () => ({
      ok: false,
      status: 502,
      json: async () => ({ error: 'OpenAI rejected the server API key (401).' }),
    }));

    await expect(startConnection({})).rejects.toThrow('OpenAI rejected the server API key (401).');
    expect(mockTrack.stop).toHaveBeenCalled();
  });

  test('OpenAI refuses the SDP offer: error includes status + reason, resources released', async () => {
    global.fetch.mockImplementation(async (url) => {
      if (url.includes('/getEKey')) return keyResponse();
      return {
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: 'Invalid realtime token' } }),
      };
    });
    const onConnectionFailed = jest.fn();

    await expect(startConnection({ onConnectionFailed })).rejects.toThrow(/\(401\): Invalid realtime token/);
    expect(onConnectionFailed).toHaveBeenCalledTimes(1);
    expect(mockPeerConnection.close).toHaveBeenCalled();
    expect(mockTrack.stop).toHaveBeenCalled();
    expect(mockPeerConnection.setRemoteDescription).not.toHaveBeenCalled();
  });

  test('uses GA event names for transcripts and speaking state', async () => {
    const cb = {
      onUserTranscript: jest.fn(),
      onAITranscript: jest.fn(),
      onAISpeakingStateChange: jest.fn(),
    };
    const conn = await startConnection(cb);
    const onMessage = handler('message');

    await send(onMessage, { type: 'response.output_audio_transcript.done', transcript: 'Hello from Theo' });
    await send(onMessage, { type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hi Theo' });
    await send(onMessage, { type: 'output_audio_buffer.started' });
    await send(onMessage, { type: 'output_audio_buffer.cleared' }); // user interrupted
    await send(onMessage, { type: 'output_audio_buffer.started' });
    await send(onMessage, { type: 'output_audio_buffer.stopped' });

    expect(cb.onAITranscript).toHaveBeenCalledWith('Hello from Theo');
    expect(cb.onUserTranscript).toHaveBeenCalledWith('Hi Theo');
    expect(cb.onAISpeakingStateChange.mock.calls.map((c) => c[0])).toEqual([true, false, true, false]);

    // Retired beta names are ignored rather than half-handled.
    await send(onMessage, { type: 'response.audio_transcript.done', transcript: 'old name' });
    expect(cb.onAITranscript).toHaveBeenCalledTimes(1);
    conn.dispose();
  });

  test('a failed response is reported to the caller', async () => {
    const onConnectionFailed = jest.fn();
    const conn = await startConnection({ onConnectionFailed });

    await send(handler('message'), {
      type: 'response.done',
      response: { status: 'failed', status_details: { error: { message: 'AI processing failed' } } },
    });

    expect(onConnectionFailed).toHaveBeenCalledWith('AI processing failed');
    conn.dispose();
  });

  test('reports token usage for cost monitoring', async () => {
    const onUsage = jest.fn();
    const conn = await startConnection({ onUsage });
    const usage = { total_tokens: 10, input_tokens: 4, output_tokens: 6 };

    await send(handler('message'), { type: 'response.done', response: { status: 'completed', usage } });

    expect(onUsage).toHaveBeenCalledWith(usage);
    const post = global.fetch.mock.calls.find((c) => c[0] === `${BACKEND}/realtime/usage`);
    expect(JSON.parse(post[1].body)).toEqual({ usage, model: 'gpt-realtime-2.1-mini' });
    conn.dispose();
  });

  test('hangs up after the idle limit but not while the conversation is active', async () => {
    jest.useFakeTimers();
    const onSessionTimeout = jest.fn();
    global.fetch.mockImplementation(async (url) =>
      url.includes('/getEKey')
        ? keyResponse({ idleTimeoutMs: 30000, maxSessionMs: 900000 })
        : { ok: true, status: 201, text: async () => 'answer' }
    );
    const conn = await startConnection({ onSessionTimeout });

    jest.advanceTimersByTime(25000);
    await send(handler('message'), { type: 'input_audio_buffer.speech_started' }); // user spoke
    jest.advanceTimersByTime(25000);
    expect(onSessionTimeout).not.toHaveBeenCalled();

    jest.advanceTimersByTime(15000);
    expect(onSessionTimeout).toHaveBeenCalledWith('idle');
    conn.dispose();
  });

  test('enforces the maximum session length', async () => {
    jest.useFakeTimers();
    const onSessionTimeout = jest.fn();
    global.fetch.mockImplementation(async (url) =>
      url.includes('/getEKey')
        ? keyResponse({ idleTimeoutMs: 0, maxSessionMs: 60000 })
        : { ok: true, status: 201, text: async () => 'answer' }
    );
    const conn = await startConnection({ onSessionTimeout });

    jest.advanceTimersByTime(60001);
    expect(onSessionTimeout).toHaveBeenCalledWith('max');
    conn.dispose();
  });

  test('dispose() stops timers and ignores late events', async () => {
    jest.useFakeTimers();
    const cb = { onSessionTimeout: jest.fn(), onAITranscript: jest.fn() };
    const conn = await startConnection(cb);
    const onMessage = handler('message');

    conn.dispose();
    jest.advanceTimersByTime(60 * 60 * 1000);
    await send(onMessage, { type: 'response.output_audio_transcript.done', transcript: 'late' });

    expect(cb.onSessionTimeout).not.toHaveBeenCalled();
    expect(cb.onAITranscript).not.toHaveBeenCalled();
  });

  test('runs a tool call and returns its output to the model', async () => {
    const conn = await startConnection({});

    await send(handler('message'), {
      type: 'response.function_call_arguments.done',
      name: 'switchTab',
      call_id: 'call_1',
      arguments: JSON.stringify({ tabName: 'Menu' }),
    });

    const sent = mockDataChannel.send.mock.calls.map((c) => JSON.parse(c[0]));
    expect(sent[0]).toEqual({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ ok: true }) },
    });
    expect(sent[1]).toEqual({ type: 'response.create' });
    conn.dispose();
  });
});
