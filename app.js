const player = document.getElementById('player');
const topicInput = document.getElementById('topic');
const statusEl = document.getElementById('status');
const curTimeEl = document.getElementById('curTime');
const totTimeEl = document.getElementById('totTime');
const progressFill = document.getElementById('progressFill');
const progressBar = document.getElementById('progressBar');
const volSlider = document.getElementById('volSlider');
const volText = document.getElementById('volText');
const volIcon = document.getElementById('volIcon');

let playlist = [], currentIndex = 0, currentTrackTitle = '';
let failStreak = 0, isManuallyPaused = false, lastTime = 0, stall = 0;
let hls = null, lastDuration = 0, isDragging = false;

function getStore(key, def) {
  try { const v = localStorage.getItem(key); return v !== null ? JSON.parse(v) : def; } catch (e) { return def; }
}
function setStore(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
}
function updateStatus(text) {
  statusEl.textContent = text;
  setStore('lastStatus', text);
}
function fmtTime(sec) {
  if (!sec || isNaN(sec) || !isFinite(sec)) return '0:00';
  return Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
}
function shuffleArray(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
function updateVolUI(val) {
  volSlider.value = val;
  volText.textContent = val + '%';
  volIcon.textContent = val == 0 ? '🔇' : (val < 45 ? '🔉' : '🔊');
  player.volume = Math.max(0, Math.min(1, val / 100));
}

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => { isManuallyPaused = false; player.play().catch(() => {}); updateStatus('▶ ' + currentTrackTitle); });
  navigator.mediaSession.setActionHandler('pause', () => { isManuallyPaused = true; player.pause(); updateStatus('⏸ Пауза: ' + currentTrackTitle); });
  navigator.mediaSession.setActionHandler('nexttrack', () => shiftTrack(1, false));
  navigator.mediaSession.setActionHandler('previoustrack', () => shiftTrack(-1, false));
}

async function fetchFromArchive(query) {
  try {
    const q = encodeURIComponent('(' + query + ') AND mediatype:audio');
    const resp = await fetch('https://archive.org' + q + '&fl[]=identifier,title,creator&rows=25&output=json');
    if (!resp.ok) return [];
    const docs = ((await resp.json()).response?.docs) || [];
    const tracks = [];
    for (const d of docs) {
      if (!d.identifier) continue;
      const meta = await (await fetch('https://archive.org' + d.identifier + '/files')).json();
      const mp3 = (meta.result || []).find(f => f.name && f.name.endsWith('.mp3') && Number(f.length) >= 45 && Number(f.length) <= 600);
      if (mp3) {
        tracks.push({
          id: 'ia_' + d.identifier,
          title: '[' + fmtTime(Number(mp3.length)) + '] ' + (d.creator || 'Archive') + ' — ' + (d.title || d.identifier),
          url: 'https://archive.org' + d.identifier + '/' + encodeURIComponent(mp3.name),
          protocol: 'progressive', source: 'direct'
        });
        if (tracks.length >= 10) break;
      }
    }
    return tracks;
  } catch (e) { return []; }
}

async function fetchFromAudius(query) {
  try {
    const host = 'https://audius.co';
    const resp = await fetch(host + '/v1/tracks/search?query=' + encodeURIComponent(query) + '&app_name=MusicGemini&limit=25');
    if (!resp.ok) return [];
    const data = await resp.json();
    const tracks = [];
    for (const item of (data.data || [])) {
      if (!item.id || !item.is_streamable) continue;
      const dur = Math.round(item.duration || 0);
      if (dur < 45 || dur > 600) continue;
      tracks.push({
        id: 'aud_' + item.id,
        title: '[' + fmtTime(dur) + '] ' + (item.user ? item.user.name : 'Artist') + ' — ' + item.title,
        url: host + '/v1/tracks/' + item.id + '/stream?app_name=MusicGemini',
        protocol: 'progressive', source: 'direct'
      });
    }
    return tracks;
  } catch (e) { return []; }
}
async function getSoundCloudClientId(forceRefresh = false) {
  if (!forceRefresh) {
    const cid = getStore('scClientId', null);
    const ctime = getStore('scClientTime', 0);
    if (cid && (Date.now() - ctime < 1800000)) return cid;
  }
  const html = await (await fetch('https://soundcloud.com')).text();
  const scripts = html.match(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g) || [];
  for (const jsUrl of scripts.reverse().slice(0, 5)) {
    try {
      const jsText = await (await fetch(jsUrl)).text();
      const m = jsText.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/);
      if (m && m[1]) {
        setStore('scClientId', m[1]);
        setStore('scClientTime', Date.now());
        return m[1];
      }
    } catch (e) {}
  }
  throw new Error('SC key');
}

async function fetchFromSoundCloud(query, offset, forceRefresh = false) {
  const clientId = await getSoundCloudClientId(forceRefresh);
  const resp = await fetch('https://soundcloud.com' + encodeURIComponent(query) + '&client_id=' + clientId + '&limit=35&offset=' + offset);
  if (!resp.ok) {
    if (!forceRefresh) return fetchFromSoundCloud(query, offset, true);
    throw new Error('SC ' + resp.status);
  }
  const data = await resp.json();
  const tracks = [];
  for (const item of (data.collection || [])) {
    if (item.streamable === false || item.policy === 'SNIP' || item.policy === 'BLOCK') continue;
    const durSec = Math.round((item.duration || 0) / 1000);
    if (durSec < 45 || durSec > 600) continue;
    const tList = (item.media && item.media.transcodings) ? item.media.transcodings : [];
    const prog = tList.find(t => t.format && t.format.protocol === 'progressive' && t.url) || tList.find(t => t.format && t.format.protocol === 'hls' && t.url);
    if (!prog) continue;
    tracks.push({
      id: String(item.id),
      title: '[' + fmtTime(durSec) + '] ' + (item.user ? item.user.username : 'Artist') + ' — ' + item.title,
      rawTranscoding: prog.url,
      protocol: prog.format.protocol,
      source: 'sc'
    });
  }
  return tracks;
}

async function searchTracks(query, isRefill = false) {
  failStreak = 0;
  setStore('lastTopic', query);
  updateStatus(isRefill ? 'Подгружаю новые: ' + query + '...' : 'Ищу треки: ' + query + '...');
  let tracks = await fetchFromArchive(query);
  if (!tracks.length) tracks = await fetchFromAudius(query);
  if (!tracks.length) {
    const offset = Math.floor(Math.random() * 4) * 20;
    try {
      tracks = await fetchFromSoundCloud(query, offset, false);
      if (!tracks.length && offset > 0) tracks = await fetchFromSoundCloud(query, 0, false);
    } catch (e) {}
  }
  if (!tracks.length) { updateStatus('Ничего не найдено :('); return; }

  const hist = getStore('playedHistory', []);
  const shuffled = shuffleArray(tracks);
  playlist = shuffled.filter(t => !hist.includes(t.id)).concat(shuffled.filter(t => hist.includes(t.id)));
  currentIndex = 0;
  await playCurrent();
}

async function playCurrent() {
  if (!playlist.length) return;
  const track = playlist[currentIndex];
  currentTrackTitle = '(' + (currentIndex + 1) + '/' + playlist.length + ') ' + track.title.slice(0, 38);
  updateStatus('Запуск: ' + currentTrackTitle);

  try {
    let streamUrl = track.url;
    if (track.source === 'sc') {
      const cid = await getSoundCloudClientId(false);
      let resp = await fetch(track.rawTranscoding + '?client_id=' + cid);
      if (!resp.ok) {
        const freshCid = await getSoundCloudClientId(true);
        resp = await fetch(track.rawTranscoding + '?client_id=' + freshCid);
      }
      if (!resp.ok) throw new Error('Stream ' + resp.status);
      streamUrl = (await resp.json()).url;
    }
    if (!streamUrl) throw new Error('Empty URL');

    track.resolvedUrl = streamUrl;
    let hist = getStore('playedHistory', []);
    if (track.id) {
      hist = [track.id].concat(hist.filter(id => id !== track.id)).slice(0, 50);
      setStore('playedHistory', hist);
    }

    isManuallyPaused = false; stall = 0; lastTime = 0;
    if (hls) { hls.destroy(); hls = null; }
    if ('mediaSession' in navigator) {
      const clean = (track.title || 'Vibe').replace(/^\[.*?\]\s*/, '').split(' — ');
      navigator.mediaSession.metadata = new MediaMetadata({ title: clean[1] || clean[0], artist: clean[0] || 'Музыка.Gemini' });
    }
    if (streamUrl.includes('.m3u8') && typeof Hls !== 'undefined' && Hls.isSupported()) {
      hls = new Hls();
      hls.loadSource(streamUrl);
      hls.attachMedia(player);
      hls.on(Hls.Events.MANIFEST_PARSED, () => player.play().catch(() => shiftTrack(1, true)));
      hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) shiftTrack(1, true); });
    } else {
      player.src = streamUrl;
      player.play().catch(() => shiftTrack(1, true));
    }
    updateStatus('▶ ' + currentTrackTitle);
  } catch (e) { await shiftTrack(1, true); }
}

async function shiftTrack(step, isAutoError = false) {
  if (isAutoError) {
    if (++failStreak >= 5) {
      failStreak = 0;
      localStorage.removeItem('scClientId');
      updateStatus('Поток недоступен, нажми «Найти» ещё раз');
      return;
    }
  } else failStreak = 0;

  if (playlist.length) {
    const rawNext = currentIndex + step;
    const lastTopic = getStore('lastTopic', '');
    if (rawNext >= playlist.length && lastTopic) { await searchTracks(lastTopic, true); return; }
    currentIndex = rawNext < 0 ? 0 : rawNext;
    await playCurrent();
  }
}

function downloadCurrentTrack() {
  const track = playlist[currentIndex];
  if (!track || !track.resolvedUrl) { updateStatus('Сначала запусти трек!'); return; }
  if (track.protocol === 'hls' || track.resolvedUrl.includes('.m3u8')) {
    updateStatus('Этот трек только для стриминга');
    return;
  }
  const a = document.createElement('a');
  a.href = track.resolvedUrl;
  a.download = track.title.replace(/^\[.*?\]\s*/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + '.mp3';
  a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  updateStatus('⬇ Открыта загрузка трека');
}

player.addEventListener('timeupdate', () => {
  if (!isDragging) {
    lastDuration = player.duration || 0;
    const cur = player.currentTime || 0;
    curTimeEl.textContent = fmtTime(cur);
    totTimeEl.textContent = fmtTime(lastDuration);
    progressFill.style.width = (lastDuration > 0 ? Math.min(100, (cur / lastDuration) * 100) : 0) + '%';
  }
});
player.addEventListener('ended', () => shiftTrack(1, true));
player.addEventListener('error', () => { if (!isManuallyPaused && player.src) shiftTrack(1, true); });

setInterval(() => {
  if (!isManuallyPaused && player.src && !player.paused && player.readyState >= 3) {
    if (player.currentTime === lastTime) {
      if (++stall >= 4) { stall = 0; shiftTrack(1, true); }
    } else { stall = 0; lastTime = player.currentTime; }
  }
}, 2000);

function startVibe(customQuery) {
  const query = (customQuery || topicInput.value).trim();
  if (!query) { updateStatus('Введи тему трека!'); return; }
  topicInput.value = query;
  searchTracks(query, false);
}

document.getElementById('playBtn').addEventListener('click', () => startVibe());
topicInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') startVibe(); });
document.getElementById('pauseBtn').addEventListener('click', () => { if (player.src && !player.paused) { isManuallyPaused = true; player.pause(); updateStatus('⏸ Пауза: ' + currentTrackTitle); } });
document.getElementById('resumeBtn').addEventListener('click', () => { if (player.src && player.paused) { isManuallyPaused = false; player.play().catch(() => {}); updateStatus('▶ ' + currentTrackTitle); } });
document.getElementById('prevBtn').addEventListener('click', () => shiftTrack(-1, false));
document.getElementById('nextBtn').addEventListener('click', () => shiftTrack(1, false));
document.getElementById('dlBtn').addEventListener('click', downloadCurrentTrack);
document.querySelectorAll('.preset').forEach(btn => btn.addEventListener('click', () => startVibe(btn.dataset.q)));

volSlider.addEventListener('input', () => {
  const val = Number(volSlider.value);
  updateVolUI(val);
  setStore('savedVolume', val);
});

function calcRatio(clientX) {
  const rect = progressBar.getBoundingClientRect();
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
}
progressBar.addEventListener('pointerdown', (e) => { if (lastDuration) { isDragging = true; progressFill.style.width = (calcRatio(e.clientX) * 100) + '%'; } });
window.addEventListener('pointermove', (e) => { if (isDragging && lastDuration) { const r = calcRatio(e.clientX); progressFill.style.width = (r * 100) + '%'; curTimeEl.textContent = fmtTime(r * lastDuration); } });
window.addEventListener('pointerup', (e) => { if (isDragging) { isDragging = false; if (player.src) player.currentTime = calcRatio(e.clientX) * lastDuration; } });

topicInput.value = getStore('lastTopic', '');
updateVolUI(getStore('savedVolume', 85));
