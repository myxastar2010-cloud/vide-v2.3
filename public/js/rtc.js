'use strict';

/*
 * WebRTC mesh: голос, камеры и трансляция экрана.
 * Каждая пара участников связана одним RTCPeerConnection
 * («perfect negotiation»). Дорожки помечаются метками
 * mic / cam / screen / screenAudio через карту mid -> label.
 *
 * Звук участников играет через обычные <audio>-элементы —
 * это надёжно работает на iOS/Android (WebAudio для удалённых
 * потоков там часто молчит). WebAudio используется только
 * для индикации речи (анализатор не влияет на звук).
 */

const RTC = (() => {
  let iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  fetch('/ice').then((r) => r.json()).then((j) => {
    if (j && Array.isArray(j.iceServers) && j.iceServers.length) iceServers = j.iceServers;
  }).catch(() => {});

  const peers = new Map(); // socketId -> peer
  const local = { mic: null, cam: null, screen: null, screenAudio: null };
  // постоянный контейнер исходящей трансляции: стабильный stream id
  // гарантирует, что у зрителей видео и звук всегда попадают в один поток,
  // даже после остановки и повторного запуска демонстрации
  const screenWire = new MediaStream();

  let deafened = false;
  let loudMode = false;     // «громкая связь»: голоса через WebAudio с усилением
  let analyserCtx = null;   // WebAudio: индикация речи + усиление громкой связи
  let selfAnalyser = null;
  let selfSrcNode = null;

  /* скрытый контейнер: прикреплённые к DOM аудиоэлементы надёжнее играют на Android */
  let audioDock = null;
  function dockEl(el) {
    if (!audioDock) {
      audioDock = document.createElement('div');
      audioDock.style.display = 'none';
      document.body.appendChild(audioDock);
    }
    audioDock.appendChild(el);
  }

  /* элементы, которым браузер не дал заиграть до жеста пользователя */
  const pendingPlay = new Set();
  function tryPlay(el) {
    const p = el.play();
    if (p) p.then(() => pendingPlay.delete(el)).catch(() => pendingPlay.add(el));
  }
  function flushPending() {
    for (const el of Array.from(pendingPlay)) tryPlay(el);
  }

  /* колбэки наружу */
  const api = {
    onCam: () => {},          // (peerId, stream|null)
    onScreen: () => {},       // (peerId, stream)
    onSpeaking: () => {},     // (peerId | 'self', bool)
    onScreenEnded: () => {},  // локальная трансляция прервана пользователем
  };

  function send(to, data) {
    if (App.socket) App.socket.emit('rtc:signal', { to, data });
  }

  /* ---------- Анализ речи (не влияет на воспроизведение) ---------- */

  function ensureAnalyserCtx() {
    if (analyserCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { analyserCtx = new AC(); } catch {}
  }

  function resumeCtx() {
    if (analyserCtx && analyserCtx.state === 'suspended') analyserCtx.resume().catch(() => {});
  }
  document.addEventListener('pointerdown', () => { resumeCtx(); flushPending(); }, { capture: true });
  document.addEventListener('keydown', resumeCtx, { capture: true });

  function makeAnalyser(stream) {
    ensureAnalyserCtx();
    if (!analyserCtx) return { src: null, analyser: null };
    try {
      const src = analyserCtx.createMediaStreamSource(stream);
      const analyser = analyserCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      return { src, analyser };
    } catch { return { src: null, analyser: null }; }
  }

  /* ---------- Воспроизведение голоса ---------- */

  function attachMicAudio(peer, stream) {
    detachMicAudio(peer);
    peer.audioEl = new Audio();
    peer.audioEl.autoplay = true;
    peer.audioEl.srcObject = stream;
    dockEl(peer.audioEl);
    const a = makeAnalyser(stream);
    peer.srcNode = a.src;
    peer.analyser = a.analyser;
    applyOutput(peer);
    tryPlay(peer.audioEl);
    resumeCtx();
  }

  /* маршрутизация голоса: обычный режим — элемент,
     громкая связь — WebAudio-усиление (элемент глушится) */
  function applyOutput(peer) {
    const el = peer.audioEl;
    if (!el) return;
    const wantBoost = loudMode && peer.srcNode && analyserCtx;
    if (wantBoost) {
      if (!peer.boost) {
        try {
          peer.boost = analyserCtx.createGain();
          peer.srcNode.connect(peer.boost);
          peer.boost.connect(analyserCtx.destination);
        } catch { peer.boost = null; }
      }
      if (peer.boost) {
        peer.boost.gain.value = deafened ? 0 : peer.volume * 2.2;
        el.muted = true;
        resumeCtx();
        return;
      }
    }
    if (peer.boost) { try { peer.boost.disconnect(); } catch {} peer.boost = null; }
    el.muted = deafened;
    el.volume = Math.min(1, Math.max(0, peer.volume));
  }

  function detachMicAudio(peer) {
    if (peer.boost) { try { peer.boost.disconnect(); } catch {} peer.boost = null; }
    if (peer.srcNode) { try { peer.srcNode.disconnect(); } catch {} peer.srcNode = null; }
    peer.analyser = null;
    if (peer.audioEl) {
      pendingPlay.delete(peer.audioEl);
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
      peer.audioEl = null;
    }
  }

  /* ---------- Индикация речи ---------- */

  const speakState = new Map(); // id -> {on, lastLoud}
  const buf = new Uint8Array(512);

  function rms(analyser) {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  setInterval(() => {
    const now = Date.now();
    const check = (id, analyser) => {
      if (!analyser) return;
      const loud = rms(analyser) > 0.045;
      let st = speakState.get(id);
      if (!st) { st = { on: false, lastLoud: 0 }; speakState.set(id, st); }
      if (loud) st.lastLoud = now;
      const next = loud || (st.on && now - st.lastLoud < 350);
      if (next !== st.on) { st.on = next; api.onSpeaking(id, next); }
    };
    check('self', selfAnalyser);
    for (const p of peers.values()) check(p.id, p.analyser);
  }, 120);

  /* ---------- Peer ---------- */

  function currentMidLabels(p) {
    const map = {};
    for (const t of p.pc.getTransceivers()) {
      if (t.mid === null) continue;
      for (const [label, sender] of Object.entries(p.senders)) {
        if (sender && t.sender === sender) map[t.mid] = label;
      }
    }
    return map;
  }

  /* стерео и максимальный битрейт Opus для звука трансляции */
  function tuneSdp(desc) {
    return {
      type: desc.type,
      sdp: desc.sdp.replace(
        /useinbandfec=1/g,
        'useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=510000;maxplaybackrate=48000'
      ),
    };
  }

  function ensurePeer(id) {
    if (id === state.selfId) return null;
    let p = peers.get(id);
    if (p) return p;
    const pc = new RTCPeerConnection({ iceServers });
    p = {
      id, pc,
      polite: String(state.selfId) > String(id),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      midLabels: new Map(),
      senders: { mic: null, cam: null, screen: null, screenAudio: null },
      volume: 1,
      audioEl: null, srcNode: null, analyser: null,
      pendingIce: [],
    };
    peers.set(id, p);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        send(id, { description: tuneSdp(pc.localDescription), midLabels: currentMidLabels(p) });
      } catch (e) { console.warn('negotiation', e); }
      finally { p.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => send(id, { candidate });
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.ontrack = (ev) => handleTrack(p, ev);

    // отдаём новому участнику всё, что уже включено у нас
    if (local.mic) addOrReplace(p, 'mic', local.mic, null);
    if (local.cam) addOrReplace(p, 'cam', local.cam, null);
    if (local.screen) {
      addOrReplace(p, 'screen', local.screen, screenWire);
      if (local.screenAudio) addOrReplace(p, 'screenAudio', local.screenAudio, screenWire);
      tuneScreenSender(p);
    }
    return p;
  }

  function addOrReplace(p, label, track, stream) {
    const sender = p.senders[label];
    if (sender) {
      sender.replaceTrack(track).catch((e) => console.warn('replaceTrack', e));
    } else if (track) {
      p.senders[label] = p.pc.addTrack(track, stream || new MediaStream([track]));
    }
  }

  /* H.264 первым в списке кодеков: аппаратное кодирование и декодирование —
     меньше нагрузка на процессор, стабильные 60 fps без лагов */
  function preferH264(p) {
    try {
      if (!window.RTCRtpSender || !RTCRtpSender.getCapabilities) return;
      const tr = p.pc.getTransceivers().find((t) => t.sender === p.senders.screen);
      if (!tr || !tr.setCodecPreferences) return;
      const codecs = RTCRtpSender.getCapabilities('video').codecs;
      const h264 = codecs.filter((c) => /h264/i.test(c.mimeType));
      const rest = codecs.filter((c) => !/h264/i.test(c.mimeType));
      if (h264.length) tr.setCodecPreferences([...h264, ...rest]);
    } catch {}
  }

  async function tuneScreenSender(p) {
    const sender = p.senders.screen;
    if (!sender) return;
    preferH264(p);
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      // делим бюджет исходящего канала между зрителями: качество без захлёбывания
      const n = Math.max(1, peers.size);
      params.encodings[0].maxBitrate = Math.min(9000000, Math.max(2500000, Math.floor(16000000 / n)));
      try { params.encodings[0].networkPriority = 'high'; } catch {}
      params.encodings[0].priority = 'high';
      params.degradationPreference = 'maintain-framerate';
      await sender.setParameters(params);
    } catch {}
  }

  function retuneAll() {
    if (!local.screen) return;
    for (const p of peers.values()) tuneScreenSender(p);
  }

  function handleTrack(p, ev) {
    const label = p.midLabels.get(ev.transceiver.mid) || (ev.track.kind === 'audio' ? 'mic' : 'cam');
    const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);

    if (label === 'mic') {
      attachMicAudio(p, stream);
      stream.onremovetrack = () => detachMicAudio(p);
    } else if (label === 'cam') {
      api.onCam(p.id, stream);
      stream.onremovetrack = () => api.onCam(p.id, null);
    } else if (label === 'screen' || label === 'screenAudio') {
      // буфер сглаживания: чуть больше задержка — зато ровная картинка без рывков
      try { ev.receiver.jitterBufferTarget = 250; } catch {}
      try { ev.receiver.playoutDelayHint = 0.25; } catch {}
      // оба трека приходят в одном потоке (стабильный stream id);
      // уведомляем при каждом изменении, чтобы сцена пере-подключила поток
      api.onScreen(p.id, stream);
      stream.onaddtrack = () => api.onScreen(p.id, stream);
    }
  }

  async function handleSignal(from, data) {
    const p = ensurePeer(from);
    if (!p) return;
    const pc = p.pc;
    try {
      if (data.midLabels) {
        for (const [mid, label] of Object.entries(data.midLabels)) p.midLabels.set(mid, label);
      }
      if (data.description) {
        const desc = data.description;
        const readyForOffer = !p.makingOffer && (pc.signalingState === 'stable' || p.settingRemoteAnswer);
        const collision = desc.type === 'offer' && !readyForOffer;
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;
        p.settingRemoteAnswer = desc.type === 'answer';
        await pc.setRemoteDescription(desc);
        p.settingRemoteAnswer = false;
        // кандидаты, пришедшие раньше описания, применяем теперь
        while (p.pendingIce.length) {
          const c = p.pendingIce.shift();
          try { await pc.addIceCandidate(c); } catch {}
        }
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          send(from, { description: tuneSdp(pc.localDescription), midLabels: currentMidLabels(p) });
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          p.pendingIce.push(data.candidate);
        } else {
          try { await pc.addIceCandidate(data.candidate); }
          catch (e) { if (!p.ignoreOffer) console.warn('ice', e); }
        }
      }
    } catch (e) { console.warn('signal', e); }
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    detachMicAudio(p);
    try { p.pc.close(); } catch {}
    peers.delete(id);
    speakState.delete(id);
    retuneAll();
  }

  function closeAll() {
    for (const id of Array.from(peers.keys())) closePeer(id);
  }

  /* ---------- Локальные медиа ---------- */

  function setMic(track) {
    local.mic = track;
    for (const p of peers.values()) addOrReplace(p, 'mic', track, null);
    // собственный индикатор речи
    if (selfSrcNode) { try { selfSrcNode.disconnect(); } catch {} selfSrcNode = null; selfAnalyser = null; }
    if (track) {
      const a = makeAnalyser(new MediaStream([track]));
      selfSrcNode = a.src;
      selfAnalyser = a.analyser;
      resumeCtx();
    } else {
      api.onSpeaking('self', false);
      const st = speakState.get('self');
      if (st) st.on = false;
    }
  }

  function setCam(track) {
    local.cam = track;
    for (const p of peers.values()) addOrReplace(p, 'cam', track, null);
  }

  function setScreen(stream) {
    if (stream) {
      const v = stream.getVideoTracks()[0] || null;
      const a = stream.getAudioTracks()[0] || null;
      if (v) { try { v.contentHint = 'motion'; } catch {} }
      if (a) { try { a.contentHint = 'music'; } catch {} }
      local.screen = v;
      local.screenAudio = a;
      // перекладываем дорожки в стабильный контейнер
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      if (v) screenWire.addTrack(v);
      if (a) screenWire.addTrack(a);
      for (const p of peers.values()) {
        if (v) addOrReplace(p, 'screen', v, screenWire);
        if (a) addOrReplace(p, 'screenAudio', a, screenWire);
        tuneScreenSender(p);
      }
      if (v) v.addEventListener('ended', () => api.onScreenEnded());
    } else {
      if (local.screen) { try { local.screen.stop(); } catch {} }
      if (local.screenAudio) { try { local.screenAudio.stop(); } catch {} }
      local.screen = null;
      local.screenAudio = null;
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      for (const p of peers.values()) {
        addOrReplace(p, 'screen', null, null);
        addOrReplace(p, 'screenAudio', null, null);
      }
    }
  }

  function setVolume(id, v) {
    const p = peers.get(id);
    if (!p) return;
    p.volume = Math.min(1, Math.max(0, v));
    applyOutput(p);
  }

  function setDeafened(b) {
    deafened = b;
    for (const p of peers.values()) applyOutput(p);
  }

  function setLoud(b) {
    loudMode = b;
    ensureAnalyserCtx();
    resumeCtx();
    for (const p of peers.values()) applyOutput(p);
  }

  /* прогрев аудио по жесту пользователя */
  function warmup() {
    ensureAnalyserCtx();
    resumeCtx();
    flushPending();
  }

  return {
    ensurePeer, handleSignal, closePeer, closeAll,
    setMic, setCam, setScreen, setVolume, setDeafened, setLoud, warmup,
    retuneAll,
    get peerCount() { return peers.size; },
    set onCam(fn) { api.onCam = fn; },
    set onScreen(fn) { api.onScreen = fn; },
    set onSpeaking(fn) { api.onSpeaking = fn; },
    set onScreenEnded(fn) { api.onScreenEnded = fn; },
  };
})();
