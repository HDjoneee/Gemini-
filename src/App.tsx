import React, { useState, useEffect, useRef, useCallback } from 'react';
import { GoogleGenAI, Modality } from "@google/genai";
import { Mic, MicOff, Volume2, VolumeX, Settings, Power, MessageSquare, Sparkles } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';

// --- Audio Utilities ---

/**
 * Converts Float32Array to Int16Array (PCM 16-bit).
 */
function floatTo16BitPCM(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    output[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return output;
}

/**
 * Encodes Int16Array to Base64.
 */
function base64EncodePCM(pcmData: Int16Array): string {
  const bytes = new Uint8Array(pcmData.buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// --- Components ---

export default function App() {
  const [isConnected, setIsConnected] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [status, setStatus] = useState('准备就绪');
  const [transcript, setTranscript] = useState('');
  const [aiTranscript, setAiTranscript] = useState('');
  const [volume, setVolume] = useState(0);

  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sessionRef = useRef<any>(null);
  const audioQueueRef = useRef<Float32Array[]>([]);
  const isPlayingRef = useRef(false);

  // Initialize Audio Context
  const initAudio = useCallback(async () => {
    if (!audioContextRef.current) {
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({
        sampleRate: 16000,
      });
    }
    if (audioContextRef.current.state === 'suspended') {
      await audioContextRef.current.resume();
    }
  }, []);

  // Play audio from queue
  const playNextInQueue = useCallback(async () => {
    if (isPlayingRef.current || audioQueueRef.current.length === 0 || !audioContextRef.current) return;

    isPlayingRef.current = true;
    const pcmData = audioQueueRef.current.shift()!;
    
    const buffer = audioContextRef.current.createBuffer(1, pcmData.length, 24000); // Gemini output is 24kHz
    buffer.getChannelData(0).set(pcmData);

    const source = audioContextRef.current.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContextRef.current.destination);
    
    // Simple volume analysis for visualizer
    const analyzer = audioContextRef.current.createAnalyser();
    source.connect(analyzer);
    const dataArray = new Uint8Array(analyzer.frequencyBinCount);
    
    const updateVolume = () => {
      if (!isPlayingRef.current) return;
      analyzer.getByteFrequencyData(dataArray);
      const average = dataArray.reduce((a, b) => a + b) / dataArray.length;
      setVolume(average / 128);
      requestAnimationFrame(updateVolume);
    };
    updateVolume();

    source.onended = () => {
      isPlayingRef.current = false;
      setVolume(0);
      playNextInQueue();
    };
    source.start();
  }, []);

  const startSession = async () => {
    try {
      setStatus('正在连接...');
      await initAudio();

      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      
      const sessionPromise = ai.live.connect({
        model: "gemini-2.5-flash-native-audio-preview-09-2025",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } },
          },
          systemInstruction: "你是一个贴心的语音助手。请用简洁、自然、像朋友一样的语气进行对话。尽量简短，适合语音交流。",
          outputAudioTranscription: {},
          inputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            setIsConnected(true);
            setStatus('通话中');
            startMic();
          },
          onmessage: async (message: any) => {
            // Handle audio output
            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio) {
              const binaryString = atob(base64Audio);
              const bytes = new Uint8Array(binaryString.length);
              for (let i = 0; i < binaryString.length; i++) {
                bytes[i] = binaryString.charCodeAt(i);
              }
              const pcm16 = new Int16Array(bytes.buffer);
              const float32 = new Float32Array(pcm16.length);
              for (let i = 0; i < pcm16.length; i++) {
                float32[i] = pcm16[i] / 32768.0;
              }
              audioQueueRef.current.push(float32);
              playNextInQueue();
            }

            // Handle interruption
            if (message.serverContent?.interrupted) {
              audioQueueRef.current = [];
              isPlayingRef.current = false;
              setVolume(0);
            }

            // Handle transcription
            if (message.serverContent?.modelTurn?.parts?.[0]?.text) {
               setAiTranscript(prev => prev + message.serverContent.modelTurn.parts[0].text);
            }
            if (message.serverContent?.userTurn?.parts?.[0]?.text) {
               setTranscript(message.serverContent.userTurn.parts[0].text);
               setAiTranscript(''); // Clear AI transcript when user starts speaking
            }
          },
          onclose: () => {
            stopSession();
          },
          onerror: (err) => {
            console.error('Session Error:', err);
            setStatus('连接错误');
            stopSession();
          }
        }
      });

      sessionRef.current = await sessionPromise;
    } catch (error) {
      console.error('Failed to start session:', error);
      setStatus('启动失败');
    }
  };

  const startMic = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      
      const source = audioContextRef.current!.createMediaStreamSource(stream);
      const processor = audioContextRef.current!.createScriptProcessor(4096, 1, 1);
      
      processor.onaudioprocess = (e) => {
        if (!isConnected || isMuted) return;
        
        const inputData = e.inputBuffer.getChannelData(0);
        const pcm16 = floatTo16BitPCM(inputData);
        const base64 = base64EncodePCM(pcm16);
        
        sessionRef.current?.sendRealtimeInput({
          media: { data: base64, mimeType: 'audio/pcm;rate=16000' }
        });

        // Visualizer for user input
        const average = inputData.reduce((a, b) => a + Math.abs(b), 0) / inputData.length;
        if (!isPlayingRef.current) {
          setVolume(average * 2);
        }
      };

      source.connect(processor);
      processor.connect(audioContextRef.current!.destination);
      processorRef.current = processor;
      setIsRecording(true);
    } catch (err) {
      console.error('Mic Error:', err);
    }
  };

  const stopSession = () => {
    setIsConnected(false);
    setIsRecording(false);
    setStatus('准备就绪');
    
    streamRef.current?.getTracks().forEach(track => track.stop());
    processorRef.current?.disconnect();
    sessionRef.current?.close();
    
    sessionRef.current = null;
    streamRef.current = null;
    processorRef.current = null;
    audioQueueRef.current = [];
    isPlayingRef.current = false;
    setVolume(0);
  };

  const toggleMute = () => {
    setIsMuted(!isMuted);
  };

  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center p-6 font-sans">
      {/* Background Atmosphere */}
      <div className="fixed inset-0 atmosphere -z-10" />
      
      {/* Header */}
      <motion.div 
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        className="absolute top-10 flex items-center gap-3"
      >
        <div className="w-10 h-10 rounded-full bg-orange-500 flex items-center justify-center shadow-lg shadow-orange-500/20">
          <Sparkles className="text-white w-6 h-6" />
        </div>
        <h1 className="text-2xl font-serif italic tracking-wide text-orange-100/90">Gemini Voice</h1>
      </motion.div>

      {/* Main Visualizer Area */}
      <div className="relative w-full max-w-md aspect-square flex items-center justify-center">
        {/* Outer Rings */}
        <motion.div 
          animate={{ 
            scale: isConnected ? [1, 1.05, 1] : 1,
            opacity: isConnected ? [0.1, 0.2, 0.1] : 0.05
          }}
          transition={{ duration: 3, repeat: Infinity }}
          className="absolute inset-0 rounded-full border border-orange-500/30"
        />
        <motion.div 
          animate={{ 
            scale: isConnected ? [1, 1.1, 1] : 1,
            opacity: isConnected ? [0.05, 0.1, 0.05] : 0.02
          }}
          transition={{ duration: 4, repeat: Infinity, delay: 0.5 }}
          className="absolute inset-[-20px] rounded-full border border-orange-500/20"
        />

        {/* Central Orb */}
        <motion.div 
          animate={{ 
            scale: 1 + volume * 0.5,
            boxShadow: `0 0 ${20 + volume * 100}px rgba(249, 115, 22, ${0.2 + volume * 0.5})`
          }}
          className={`w-48 h-48 rounded-full flex items-center justify-center transition-colors duration-500 ${
            isConnected ? 'bg-orange-500/20 border-2 border-orange-500/50' : 'bg-white/5 border border-white/10'
          }`}
        >
          <AnimatePresence mode="wait">
            {!isConnected ? (
              <motion.div
                key="power"
                initial={{ opacity: 0, scale: 0.8 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.8 }}
                onClick={startSession}
                className="cursor-pointer group"
              >
                <Power className="w-16 h-16 text-orange-100/40 group-hover:text-orange-400 transition-colors" />
              </motion.div>
            ) : (
              <motion.div
                key="visualizer"
                className="flex items-end gap-1 h-12"
              >
                {[...Array(5)].map((_, i) => (
                  <motion.div
                    key={i}
                    animate={{ 
                      height: isPlayingRef.current ? [10, 40 * (Math.random() + 0.5), 10] : [10, 15, 10]
                    }}
                    transition={{ duration: 0.3, repeat: Infinity, delay: i * 0.05 }}
                    className="w-2 bg-orange-400 rounded-full"
                  />
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>

        {/* Status Label */}
        <div className="absolute -bottom-12 flex flex-col items-center gap-2">
          <span className="text-xs font-mono uppercase tracking-[0.2em] text-orange-200/50">{status}</span>
          {isConnected && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="flex items-center gap-2"
            >
              <div className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
              <span className="text-[10px] font-mono text-green-500/80">LIVE</span>
            </motion.div>
          )}
        </div>
      </div>

      {/* Transcripts */}
      <div className="mt-24 w-full max-w-lg space-y-6">
        <AnimatePresence>
          {transcript && (
            <motion.div 
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex items-start gap-3"
            >
              <div className="mt-1 p-1.5 rounded-lg bg-white/5 border border-white/10">
                <Mic className="w-3 h-3 text-orange-300/60" />
              </div>
              <p className="text-sm text-orange-100/70 leading-relaxed font-serif italic">
                "{transcript}"
              </p>
            </motion.div>
          )}
          
          {aiTranscript && (
            <motion.div 
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex items-start gap-3 justify-end"
            >
              <p className="text-sm text-orange-400/90 leading-relaxed text-right font-medium">
                {aiTranscript}
              </p>
              <div className="mt-1 p-1.5 rounded-lg bg-orange-500/20 border border-orange-500/30">
                <Volume2 className="w-3 h-3 text-orange-400" />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Controls */}
      <motion.div 
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="fixed bottom-10 glass-panel px-8 py-4 rounded-full flex items-center gap-8 shadow-2xl"
      >
        <button 
          onClick={toggleMute}
          className={`p-2 rounded-full transition-colors ${isMuted ? 'text-red-400 bg-red-400/10' : 'text-orange-100/60 hover:text-orange-100'}`}
        >
          {isMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
        </button>

        <button 
          onClick={isConnected ? stopSession : startSession}
          className={`w-14 h-14 rounded-full flex items-center justify-center transition-all ${
            isConnected 
              ? 'bg-red-500 hover:bg-red-600 shadow-lg shadow-red-500/20' 
              : 'bg-orange-500 hover:bg-orange-600 shadow-lg shadow-orange-500/20'
          }`}
        >
          {isConnected ? <MicOff className="text-white w-6 h-6" /> : <Mic className="text-white w-6 h-6" />}
        </button>

        <button className="p-2 text-orange-100/60 hover:text-orange-100 transition-colors">
          <Settings className="w-5 h-5" />
        </button>
      </motion.div>

      {/* Footer Info */}
      <div className="absolute bottom-4 right-6 flex items-center gap-2 opacity-30">
        <span className="text-[10px] font-mono uppercase tracking-widest">Powered by Gemini 2.5</span>
      </div>
    </div>
  );
}
