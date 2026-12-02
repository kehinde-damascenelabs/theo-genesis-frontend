import { useState, useRef, useEffect, useCallback } from "react";
import { startConnection } from "../service/realtimeAPI/startConnection";
import { stopConnection } from "../service/realtimeAPI/stopConnection";
import { createSilentAudio, requestWakeLock } from '../utils/helper_func';
import sessionRecorder from '../service/sessionRecorder';

export const useMicrophone = ({ onUserTranscript, onAITranscript, onSessionEnd } = {}) => {
  const [isMicOn, setIsMicOn] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isAISpeaking, setIsAISpeaking] = useState(false);
  const [connectionError, setConnectionError] = useState(null);
  // Synchronous guard: state updates are async, so a fast double-click could
  // otherwise open two billable sessions.
  const startingRef = useRef(false);
  const stopRef = useRef(() => {});
  const connectionRef = useRef(null);
  const barsRef = useRef([]);
  const audioContextRef = useRef(null);
  const animationIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const silentAudioRef = useRef(null);

  // Audio processing refs
  const mergedAnalyserRef = useRef(null);
  const gainNodeRef = useRef(null);
  const microphoneStreamRef = useRef(null);
  const remoteSourceRef = useRef(null);

  const handleUserTranscript = useCallback((transcript) => {
    if (onUserTranscript && typeof onUserTranscript === 'function') {
      onUserTranscript(transcript);
    }
  }, [onUserTranscript]);

  const handleAITranscript = useCallback((transcript) => {
    if (onAITranscript && typeof onAITranscript === 'function') {
      onAITranscript(transcript);
    }
  }, [onAITranscript]);

  const handleAISpeakingStateChange = useCallback((isSpeaking) => {
    setIsAISpeaking(isSpeaking);
  }, []);

  const startMicrophone = async () => {
    // One live session at a time: ignore clicks while connecting or connected.
    if (startingRef.current || connectionRef.current) return;
    startingRef.current = true;
    try {
      setConnectionError(null);
      setIsConnecting(true);

      // Initialize audio context
      audioContextRef.current = new (window.AudioContext || window.webkitAudioContext)();
      // Created inside the click handler, but resume() makes sure a strict
      // autoplay policy cannot leave it suspended (silent).
      audioContextRef.current.resume?.().catch(() => {});
      
      // Create audio processing nodes
      mergedAnalyserRef.current = audioContextRef.current.createAnalyser();
      mergedAnalyserRef.current.fftSize = 512;
      
      gainNodeRef.current = audioContextRef.current.createGain();
      // Connect gain node to audio output
      gainNodeRef.current.connect(audioContextRef.current.destination);
      
      // Start WebRTC connection with callbacks for transcript events
      connectionRef.current = await startConnection({
        onUserTranscript: handleUserTranscript,
        onAITranscript: handleAITranscript,
        onAISpeakingStateChange: handleAISpeakingStateChange,
        // Runtime problems after connecting (lost network, failed response).
        onConnectionFailed: (message) => {
          setConnectionError(message);
          stopRef.current();
        },
        onError: (message) => console.warn('Realtime API reported:', message),
        // Hang up automatically when idle or at the maximum duration, so a
        // forgotten tab stops spending money.
        onSessionTimeout: (reason) => {
          setConnectionError(
            reason === 'idle'
              ? 'Conversation ended after a period of silence.'
              : 'Conversation ended because it reached the maximum length.'
          );
          stopRef.current();
        },
      });
      
      console.log("AI Connection started", connectionRef.current);

      // Mute the default audio element to prevent double playback
      if (connectionRef.current.audioEl) {
        connectionRef.current.audioEl.muted = true;
      }

      // Reuse the microphone stream the connection already opened (asking the
      // browser twice would create a second capture that is easy to leak).
      const stream = connectionRef.current.stream;
      microphoneStreamRef.current = stream;

      // Create microphone source and connect ONLY to the analyzer
      const micSource = audioContextRef.current.createMediaStreamSource(stream);
      micSource.connect(mergedAnalyserRef.current);

      // Set up remote audio handling
      let remoteTrack = null;
      if (connectionRef.current.audioEl) {
        const setupRemoteAudio = (stream) => {
          if (stream) {
            // Clean up previous remote source if it exists
            if (remoteSourceRef.current) {
              remoteSourceRef.current.disconnect();
            }

            // Get first audio track from remote stream
            if (stream.getAudioTracks().length > 0) {
              remoteTrack = stream.getAudioTracks()[0];
            }
            
            // Create new remote source
            remoteSourceRef.current = audioContextRef.current.createMediaStreamSource(stream);
            // Connect remote audio to both analyzer and gain node
            remoteSourceRef.current.connect(mergedAnalyserRef.current);
            remoteSourceRef.current.connect(gainNodeRef.current);
          }
        };

        // Handle initial remote stream if it exists
        if (connectionRef.current.audioEl.srcObject) {
          setupRemoteAudio(connectionRef.current.audioEl.srcObject);
        }

        // Handle new remote streams
        connectionRef.current.pc.ontrack = (e) => {
          connectionRef.current.audioEl.srcObject = e.streams[0];
          setupRemoteAudio(e.streams[0]);
        };
      }

      // Start recording session with available tracks
      const localTrack = microphoneStreamRef.current.getAudioTracks()[0] || null;
      await sessionRecorder.startSession(localTrack, remoteTrack);

      // Set up wake lock
      wakeLockRef.current = await requestWakeLock();
      if (!wakeLockRef.current) {
        console.warn('Using silent audio fallback to prevent screen dimming.');
        silentAudioRef.current = createSilentAudio();
        silentAudioRef.current.play().catch(console.error);
      }

      // Set up visualization
      const bufferLength = mergedAnalyserRef.current.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);

      const animateBars = () => {
        mergedAnalyserRef.current.getByteFrequencyData(dataArray);
        
        // Calculate average amplitude
        const average = dataArray.reduce((acc, val) => acc + val, 0) / dataArray.length;
        
        // Update visualization if there's significant audio activity
        if (average > 5) {
          barsRef.current.forEach((bar, index) => {
            if (bar) {
              const value = dataArray[index % bufferLength];
              const height = Math.max((value / 255) * 100, 4);
              bar.style.height = `${height}px`;
            }
          });
        }
        
        animationIdRef.current = requestAnimationFrame(animateBars);
      };

      animateBars();
      setIsMicOn(true);
    } catch (err) {
      console.error("Error starting microphone and AI:", err);
      setConnectionError(err?.message || 'Could not start the voice session.');
      stopMicrophone();
    } finally {
      startingRef.current = false;
      setIsConnecting(false);
    }
  };

  const stopMicrophone = () => {
    startingRef.current = false;
    // End the recording session first
    sessionRecorder.endSession().catch(err => {
      console.error("Error ending session recording:", err);
    });

    // Clean up WebRTC connection
    if (connectionRef.current) {
      stopConnection(connectionRef.current);
      connectionRef.current = null;
    }

    // Clean up audio streams
    if (microphoneStreamRef.current) {
      microphoneStreamRef.current.getTracks().forEach(track => track.stop());
      microphoneStreamRef.current = null;
    }

    // Clean up remote source
    if (remoteSourceRef.current) {
      remoteSourceRef.current.disconnect();
      remoteSourceRef.current = null;
    }

    // Clean up Web Audio nodes
    if (gainNodeRef.current) {
      gainNodeRef.current.disconnect();
      gainNodeRef.current = null;
    }

    if (mergedAnalyserRef.current) {
      mergedAnalyserRef.current.disconnect();
      mergedAnalyserRef.current = null;
    }

    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }

    // Stop animation
    if (animationIdRef.current) {
      cancelAnimationFrame(animationIdRef.current);
      animationIdRef.current = null;
    }

    // Reset visualization
    barsRef.current.forEach(bar => {
      if (bar) bar.style.height = "4px";
    });

    // Clean up wake lock
    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(console.error);
      wakeLockRef.current = null;
    }

    // Stop silent audio
    if (silentAudioRef.current) {
      silentAudioRef.current.pause();
      silentAudioRef.current = null;
    }

    // Call onSessionEnd callback if provided to end and print the conversation
    if (onSessionEnd && typeof onSessionEnd === 'function') {
      onSessionEnd();
    }

    setIsMicOn(false);
    setIsAISpeaking(false);
  };

  stopRef.current = stopMicrophone;

  // Release everything if the component unmounts mid-conversation.
  useEffect(() => () => {
    if (connectionRef.current) stopRef.current();
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden && isMicOn) {
        stopMicrophone();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isMicOn]);

  return { 
    isMicOn, 
    isConnecting, 
    isAISpeaking,
    connectionError,
    startMicrophone, 
    stopMicrophone, 
    barsRef 
  };
};