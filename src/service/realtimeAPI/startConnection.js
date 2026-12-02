import fns from '../function_calling';
import { agentPrompt } from '../../utils/helper_func';
import { addFunctionCallToSession } from '../../utils/transcriptService';
import { API_BASE_URL } from '../../utils/apiConfig';
import { realtimeTools } from './realtimeTools';

// OpenAI Realtime GA endpoint for WebRTC. The model is NOT named here: it is
// bound to the ephemeral key by the backend (see backend/config/realtime.js),
// so upgrading the model never requires a frontend change.
export const REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls';

// If the network drops, WebRTC reports "disconnected" first and may recover.
const DISCONNECT_GRACE_MS = 8000;
const IDLE_CHECK_INTERVAL_MS = 5000;

const call = (fn, ...args) => {
  if (typeof fn === 'function') fn(...args);
};

/** Turn a getUserMedia failure into something a person can act on. */
function describeMicError(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Plug one in or choose an input device, then try again.';
    case 'NotReadableError':
      return 'The microphone is in use by another application. Close it and try again.';
    default:
      return `Could not start the microphone: ${error?.message || 'unknown error'}`;
  }
}

/** Ask the backend for a short-lived OpenAI key (never the permanent one). */
async function fetchEphemeralKey() {
  let response;
  try {
    response = await fetch(`${API_BASE_URL}/getEKey`);
  } catch (error) {
    throw new Error(
      `Could not reach the voice server at ${API_BASE_URL}. Is the backend running? (${error.message})`
    );
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.ephemeralKey) {
    throw new Error(
      json.error || `The voice server could not start a session (HTTP ${response.status}).`
    );
  }
  return json;
}

/** Report token usage so cost can be monitored. Best effort; never blocks audio. */
function reportUsage(usage, model) {
  fetch(`${API_BASE_URL}/realtime/usage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usage, model }),
  }).catch(() => {});
}

// Sets up a WebRTC connection to OpenAI Realtime and returns handles for it.
// Resolves only once the SDP handshake succeeded; on any failure everything it
// opened (microphone, peer connection) is released before the error is thrown.
export async function startConnection(callbacks = {}) {
  const functionCalls = [];
  let stream = null;
  let pc = null;
  let closed = false;
  let idleTimer = null;
  let maxTimer = null;
  let disconnectTimer = null;

  const dispose = () => {
    closed = true;
    clearInterval(idleTimer);
    clearTimeout(maxTimer);
    clearTimeout(disconnectTimer);
  };

  const fail = (message) => {
    if (closed) return;
    console.error('Voice connection error:', message);
    call(callbacks.onConnectionFailed, message);
  };

  try {
    // 1. Microphone first. The browser permission prompt can take a while and
    //    the ephemeral key is only valid for about a minute after it is minted.
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      throw new Error(describeMicError(error));
    }

    // 2. Short-lived key + the idle/max-duration limits chosen by the backend.
    const keyInfo = await fetchEphemeralKey();
    const EPHEMERAL_KEY = keyInfo.ephemeralKey;

    // 3. Peer connection, outgoing mic track, incoming AI audio, event channel.
    pc = new RTCPeerConnection();
    pc.addTrack(stream.getAudioTracks()[0], stream);

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    pc.ontrack = (e) => (audioEl.srcObject = e.streams[0]);

    pc.onconnectionstatechange = () => {
      console.log('Connection state:', pc.connectionState);
      clearTimeout(disconnectTimer);
      if (pc.connectionState === 'failed') {
        fail('The connection to the AI was lost. Please reconnect.');
      } else if (pc.connectionState === 'disconnected') {
        disconnectTimer = setTimeout(
          () => fail('The connection to the AI was interrupted. Please reconnect.'),
          DISCONNECT_GRACE_MS
        );
      }
    };

    const dc = pc.createDataChannel('oai-events');

    // Idle / maximum-duration guards so a forgotten tab cannot keep billing.
    let lastActivity = Date.now();
    const touch = () => (lastActivity = Date.now());
    if (keyInfo.idleTimeoutMs > 0) {
      idleTimer = setInterval(() => {
        if (Date.now() - lastActivity > keyInfo.idleTimeoutMs) {
          call(callbacks.onSessionTimeout, 'idle');
        }
      }, IDLE_CHECK_INTERVAL_MS);
    }
    if (keyInfo.maxSessionMs > 0) {
      maxTimer = setTimeout(() => call(callbacks.onSessionTimeout, 'max'), keyInfo.maxSessionMs);
    }

    dc.addEventListener('message', async (e) => {
      if (closed) return;
      let event;
      try {
        event = JSON.parse(e.data);
      } catch {
        return;
      }
      if (event.type !== 'response.output_audio.delta') {
        console.log('AI Event:', event.type);
      }

      switch (event.type) {
        case 'error':
          console.error('Realtime error event:', event.error?.message, event.error);
          call(callbacks.onError, event.error?.message || 'Unknown realtime error');
          break;

        case 'response.done': {
          touch();
          if (event.response?.status === 'failed') {
            const errorMessage =
              event.response?.status_details?.error?.message || 'The AI response failed.';
            fail(errorMessage);
          }
          if (event.response?.usage) {
            reportUsage(event.response.usage, keyInfo.model);
            call(callbacks.onUsage, event.response.usage);
          }
          break;
        }

        case 'input_audio_buffer.speech_started':
        case 'response.created':
          touch();
          break;

        case 'response.output_audio_transcript.done':
          if (event.transcript) call(callbacks.onAITranscript, event.transcript);
          break;

        case 'conversation.item.input_audio_transcription.completed':
          if (event.transcript) call(callbacks.onUserTranscript, event.transcript);
          break;

        // WebRTC-only events that mark when the AI starts/stops being heard.
        // "cleared" fires when the user interrupts and unplayed audio is dropped.
        case 'output_audio_buffer.started':
          touch();
          call(callbacks.onAISpeakingStateChange, true);
          break;
        case 'output_audio_buffer.stopped':
        case 'output_audio_buffer.cleared':
          call(callbacks.onAISpeakingStateChange, false);
          break;

        case 'response.function_call_arguments.done': {
          const fn = fns[event.name];
          if (fn === undefined) break;
          touch();
          console.log(`Calling local function ${event.name}`);
          const args = JSON.parse(event.arguments);

          const functionCall = {
            timestamp: new Date().toISOString(),
            functionName: event.name,
            arguments: args,
            callId: event.call_id,
          };
          functionCalls.push(functionCall);
          addFunctionCallToSession(functionCall);
          call(callbacks.onFunctionCall, functionCalls);

          const result = await fn(args);
          if (closed || dc.readyState !== 'open') break;
          console.log('Function call result received');
          // Give OpenAI the tool output, then let the assistant answer with it.
          dc.send(
            JSON.stringify({
              type: 'conversation.item.create',
              item: {
                type: 'function_call_output',
                call_id: event.call_id,
                output: JSON.stringify(result),
              },
            })
          );
          dc.send(JSON.stringify({ type: 'response.create' }));
          break;
        }

        default:
          break;
      }
    });

    dc.addEventListener('error', (error) => {
      fail(`Data channel error: ${error?.message || 'unknown error'}`);
    });

    // When the channel opens, configure the session once and let the agent
    //    greet first. Model, voice, VAD and transcription come from the backend.
    dc.addEventListener('open', () => {
      console.log('Data channel opened, configuring session');
      dc.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: agentPrompt,
            max_output_tokens: 4096,
            tools: realtimeTools,
            tool_choice: 'auto',
          },
        })
      );
      dc.send(JSON.stringify({ type: 'response.create' }));
    });

    // 4. SDP handshake with OpenAI (GA: POST /v1/realtime/calls).
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    let sdpResponse;
    try {
      sdpResponse = await fetch(REALTIME_CALLS_URL, {
        method: 'POST',
        body: offer.sdp,
        headers: {
          Authorization: `Bearer ${EPHEMERAL_KEY}`,
          'Content-Type': 'application/sdp',
        },
      });
    } catch (error) {
      throw new Error(`Could not reach OpenAI: ${error.message}`);
    }
    const answerSdp = await sdpResponse.text();
    if (!sdpResponse.ok) {
      let detail = answerSdp;
      try {
        detail = JSON.parse(answerSdp)?.error?.message || answerSdp;
      } catch {
        /* body was not JSON */
      }
      throw new Error(`OpenAI refused the voice connection (${sdpResponse.status}): ${detail}`);
    }

    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (error) {
      throw new Error(`Could not complete the voice handshake: ${error.message}`);
    }

    return { pc, dc, audioEl, stream, functionCalls, dispose, model: keyInfo.model };
  } catch (error) {
    // Release everything this attempt opened so a retry starts clean.
    dispose();
    try {
      pc?.close();
    } catch {
      /* already closed */
    }
    stream?.getTracks().forEach((t) => t.stop());
    call(callbacks.onConnectionFailed, error.message);
    throw error;
  }
}
